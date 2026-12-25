import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { parse } from 'yaml'
import webPackage from '../package.json' with { type: 'json' }

const repo = new URL('../../../', import.meta.url)
const readRepo = (path: string) => readFile(new URL(path, repo), 'utf8')

test('package commands set Node options through the portable runner', () => {
  for (const [name, command] of Object.entries(webPackage.scripts)) {
    assert.equal(/^NODE_OPTIONS=/.test(command), false, `${name} uses a POSIX-only environment assignment`)
  }
  assert.equal(webPackage.scripts.test, 'node scripts/run-tests.mjs')
})

test('release images cover both server architectures with supply-chain evidence', async () => {
  const release = await readRepo('.github/workflows/release.yml')
  assert.match(release, /platforms: linux\/amd64,linux\/arm64/)
  assert.match(release, /provenance: mode=max/)
  assert.match(release, /sbom: true/)
})

test('host validation names Windows, macOS, and Linux explicitly', async () => {
  const workflow = await readRepo('.github/workflows/cross-platform.yml')
  for (const host of ['ubuntu-latest', 'macos-14', 'windows-latest']) assert.match(workflow, new RegExp(host))
})

test('AppKit dependencies resolve from the public registry', async () => {
  const rootPackage = await readRepo('package.json')
  const lockfile = await readRepo('pnpm-lock.yaml')
  for (const source of [rootPackage, lockfile]) {
    assert.doesNotMatch(source, /vendor\/appkit/)
    assert.doesNotMatch(source, /file:[^\n]*appkit/i)
    assert.doesNotMatch(source, /@appkit\//)
  }
})

test('the desk runner is a CI artifact, not something built on its own host', async () => {
  const compose = await readRepo('deploy/desk-runner.compose.yaml')
  const deploy = await readRepo('.github/workflows/deploy.yml')

  // The whole point. A `build:` here means the desk host needs a source tree to
  // deploy, which in practice meant a repository rsync'd to /opt/bunkhouse-src
  // and a `docker compose up` over SSH — so the runner was the one component
  // with no pipeline. It drifted three weeks behind the app and a merged fix to
  // desk-runner.mts was live nowhere.
  assert.equal(/^\s*build:/m.test(compose), false, 'the desk runner is pulled, never built on the host')
  assert.match(compose, /pull_policy: always/, 'so a redeploy of the same tag still moves')

  // The compose file and CI must name the SAME image. They did not, briefly: CI
  // was switched to publish `<package>:<tag>-desk` and the compose file was left
  // pointing at a `bunkhouse-desk-runner` package that would never exist. The
  // first loose assertion here matched either spelling and sailed past it, so
  // this derives both sides and compares them instead.
  const pkg = /^\s*IMAGE_NAME: (\S+)$/m.exec(deploy)?.[1]
  const suffix = /^\s*DESK_TAG_SUFFIX: (\S+)$/m.exec(deploy)?.[1]
  assert.ok(pkg, 'CI names the package')
  assert.ok(suffix, 'CI names the desk tag suffix')
  const deskImage = /^\s*image: \$\{BUNKHOUSE_IMAGE:-([^}]+)\}:\$\{BUNKHOUSE_TAG:-latest\}(\S*)$/m.exec(compose)
  assert.ok(deskImage, 'the desk service pins its image through BUNKHOUSE_IMAGE/BUNKHOUSE_TAG')
  assert.equal(deskImage[1], pkg, `compose pulls ${deskImage[1]} but CI pushes ${pkg}`)
  assert.equal(deskImage[2], suffix, `compose expects tag suffix "${deskImage[2]}" but CI appends "${suffix}"`)

  // CI has to actually produce the thing the compose file asks for.
  assert.match(deploy, /name: Build and push the desk-runner image/)
  assert.match(deploy, /file: .*deploy\/desk-runner\.Dockerfile/)
  // amd64 only: it boots microVMs on /dev/kvm and there is no arm64 desk host.
  const deskBuild = deploy.slice(deploy.indexOf('Build and push the desk-runner image'))
  assert.match(deskBuild.slice(0, 900), /platforms: linux\/amd64/)

  // Same tag as the app, from the same commit. The runner being a version apart
  // from the app is the failure this replaced.
  const appTag = /\$\{\{ steps\.image-tag\.outputs\.tag \}\}/
  assert.match(deskBuild.slice(0, 900), appTag, 'the runner is tagged from the same resolved tag')

  // A tag of the SAME package, not a new one. A fresh GHCR package is private by
  // default and the desk host pulls anonymously, so a second package would fail
  // to pull on the host until somebody flipped it public by hand.
  assert.match(deploy, /DESK_TAG_SUFFIX: -desk/)
  assert.equal(
    /DESK_IMAGE_NAME: ghcr\.io/.test(deploy),
    false,
    'no separate package, which would need a manual visibility change',
  )

  // And the release carries both, so one can never move without the other.
  const images = await readRepo('deploy/k8s/images/kustomization.yaml')
  assert.match(images, new RegExp(`name: bunkhouse, newName: ${pkg}, newTag: latest}`))
  assert.match(images, new RegExp(`name: bunkhouse-desk, newName: ${pkg}, newTag: latest${suffix}}`))
})

type ComposeService = {
  network_mode?: string
  read_only?: boolean
  ports?: unknown
  restart?: string
  volumes?: string[]
  command?: string[]
}

test('the egress proxy is kept in the desk runner\'s current network namespace', async () => {
  const { services } = parse(await readRepo('deploy/desk-runner.compose.yaml')) as { services: Record<string, ComposeService> }

  // Guest egress is enforced by DNAT to an address inside the runner's
  // namespace, so the proxy has to live in it.
  assert.equal(services['egress-proxy']?.network_mode, 'service:desk-runner')

  // Docker binds that to the namespace the runner had when the proxy started,
  // and a runner restart replaces it. Without the keeper, a restart leaves the
  // proxy running in an empty namespace, or exited after a failed start that
  // Docker never retries, and every desk silently loses the internet.
  const keeper = services['egress-keeper']
  assert.ok(keeper, 'a keeper re-joins the proxy whenever the runner restarts')
  assert.equal(keeper.restart, 'always')

  // It holds the Docker socket, so it must be reachable by nothing.
  assert.ok(keeper.volumes?.includes('/var/run/docker.sock:/var/run/docker.sock'))
  assert.equal(keeper.network_mode, 'none', 'no network: nothing can reach the process holding the socket')
  assert.equal(keeper.read_only, true)
  assert.equal(keeper.ports, undefined)

  // It finds the two by Compose service name, so a rename here would leave it
  // watching nothing while the outage it exists to repair comes back.
  const script = (keeper.command ?? []).join('\n')
  const watched = [...script.matchAll(/\$\$\(member ([a-z-]+)\)/g)].map((match) => match[1]!)
  assert.deepEqual([...watched].sort(), ['desk-runner', 'egress-proxy'])
  for (const name of watched) assert.ok(services[name], `the keeper watches ${name}, a service in this file`)
})

test('a release needs no access to the company network and pins what it ships', async () => {
  const deploy = await readRepo('.github/workflows/deploy.yml')
  const release = deploy.slice(deploy.indexOf('\n  release:'))
  assert.doesNotMatch(deploy, /self-hosted|DOKPLOY|secrets\.(?!GITHUB_TOKEN)/, 'the cluster pulls; nothing reaches into it')
  assert.match(release, /needs\.build\.result == 'success'/, 'only a built image can be released')
  assert.match(release, /an image is not pinned/, 'a release never ships a moving tag')
  assert.match(release, /refs\/heads\/main' && '-branch'/, 'a branch build is a pre-release that production ignores')
  assert.match(release, /flux push artifact "oci:\/\/\$IMAGE_NAME-deploy:\$VERSION"/)
})

type Container = { name: string; command?: string[]; env: { name: string }[]; securityContext?: unknown }
type Manifest = {
  kind: string
  spec: {
    strategy: { type?: string; rollingUpdate: { maxUnavailable: number } }
    template: { spec: { terminationGracePeriodSeconds: number; containers: Container[] } }
  }
}
const manifests = async (file: string) =>
  (await readRepo(`deploy/k8s/${file}`)).split(/^---$/m).map((part) => parse(part) as Manifest)

test('the database migrates in its own step, never from an app copy', async () => {
  const job = (await manifests('migrate/job.yaml'))[0]!
  assert.equal(job.kind, 'Job')
  assert.match(JSON.stringify(job.spec), /scripts\/migrate\.mts/)
  const web = (await manifests('app/web.yaml')).find((m) => m.kind === 'Deployment')!
  const container = web.spec.template.spec.containers[0]!
  // The image's own CMD migrates first. Two web copies would race it.
  assert.ok(container.command, 'web overrides the image command')
  assert.doesNotMatch(JSON.stringify(container.command), /migrate/)
  assert.equal(web.spec.strategy.rollingUpdate.maxUnavailable, 0)
})

test('the worker may finish its runs before an update ends it', async () => {
  const worker = (await manifests('app/worker.yaml')).find((m) => m.kind === 'Deployment')!
  const source = await readRepo('apps/web/scripts/worker.mts')
  const budget = Number(/DRAIN_BUDGET_MS\s*=\s*([\d_]+)/.exec(source)?.[1]?.replaceAll('_', ''))
  assert.ok(budget > 0, 'the worker states its drain budget')
  assert.ok(worker.spec.template.spec.terminationGracePeriodSeconds * 1000 >= budget + 20_000)
})

test('desks get two devices and one capability, and share a network with their proxy', async () => {
  const desks = (await manifests('app/desks.yaml')).find((m) => m.kind === 'Deployment')!
  const [runner, proxy] = desks.spec.template.spec.containers as [Container, Container]
  assert.equal(runner.name, 'runner')
  assert.equal(proxy.name, 'egress-proxy', 'one pod is one network, so guest traffic always finds the proxy')
  assert.deepEqual(runner.securityContext, { capabilities: { add: ['NET_ADMIN'] } }, 'never privileged')
  assert.equal(desks.spec.strategy.type, 'Recreate', 'two runners must never share the disks')
  const names = runner.env.map((entry) => entry.name).join(' ')
  assert.doesNotMatch(names, /DB_URL|REDIS|STORAGE|APPKIT_SECRET/, 'the runner holds nothing worth taking')
})
