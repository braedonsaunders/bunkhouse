# Bunkhouse on Kubernetes

Each release is one OCI artifact, `ghcr.io/braedonsaunders/bunkhouse-deploy:1.0.<run>`: these files plus the exact
image digest. The cluster pulls it; nothing outside needs access to the cluster. Apply `migrate`, wait for the Job,
then apply `app`. With Flux: one OCIRepository and two Kustomizations, where `app` has `dependsOn: migrate`.

| Part | Copies | Update |
|---|---|---|
| `web` | 2 | New copy first, then the old one leaves |
| `worker` | 2 | Finishes its runs first (180 s) |
| `voice-agent` | 1 | A call may finish first |
| `remote-gateway`, `guacd` | 1 | Open remote sessions end |
| `livekit`, `livekit-egress` | 1 | Calls end |
| `desks` | 1 | The agents' machines shut down and start again on their next task; their disks stay |

**Desks** (one microVM per agent) run in the pod `desks`, on a node of their own:
- label `bunkhouse.dev/desks=true`, taint `desks=only:NoSchedule`, KVM available
- kubelet flag `allowed-unsafe-sysctls=net.ipv4.ip_forward`
- [generic-device-plugin](https://github.com/squat/generic-device-plugin) offering `/dev/kvm` and `/dev/net/tun` as `squat.ai/kvm` and `squat.ai/tun`
- volume claim `desks` on a local XFS disk (`mkfs.xfs -m reflink=1`), with the golden image from `deploy/desk-image` in `agent-disks/`

Set `BUNKHOUSE_DESK_URL=http://desks:8080`.

**You provide, in one namespace:**
- ConfigMap `bunkhouse`: `APP_URL`, `LIVEKIT_URL`, `BUNKHOUSE_DESK_URL`, `BUNKHOUSE_REMOTE_GATEWAY_URL=http://remote-gateway:8090`, `APPKIT_STORAGE_ENDPOINT`, `APPKIT_STORAGE_BUCKET`
- Secret `bunkhouse`: `BUNKHOUSE_DB_URL`, `BUNKHOUSE_SUPER_URL`, `BUNKHOUSE_REDIS_URL`, `APPKIT_SECRET`, `BETTER_AUTH_SECRET`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `APPKIT_STORAGE_ACCESS_KEY_ID`, `APPKIT_STORAGE_SECRET_ACCESS_KEY`, `BUNKHOUSE_DESK_TOKEN`, `BUNKHOUSE_REMOTE_GATEWAY_TOKEN`, `BUNKHOUSE_REMOTE_CIPHER_KEY`, and for a first install `ADMIN_EMAIL`, `ADMIN_PASSWORD`
- Secret `bunkhouse-media`: `LIVEKIT_CONFIG` (with `rtc.node_ip` set to the address of `livekit-media`, and TURN with `tls_port: 443`, `external_tls: true`) and `EGRESS_CONFIG_BODY`
- Ingress: the app's name to `web`, the LiveKit name to `livekit`, and a TCP route for the TURN name that ends its TLS and forwards to `livekit-media:5349`
