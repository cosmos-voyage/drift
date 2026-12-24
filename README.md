# Drift（随波快传）

极轻量、自托管的类 PairDrop 跨端 **WebRTC P2P** 文件 / 文件夹 / 文字快传工具。打开网页即用，免装客户端，信令服务端永远不触碰任何文件字节。

> 与原生大文件极速工具 [`ferry`](https://github.com/cosmos-voyage/ferry) 互补：`ferry` 负责装机级满带宽大文件传输，`drift` 负责手机、平板与临时电脑打开浏览器即传。

## 核心特性

- **同局域网自动发现**：RFC1918 私网 / 回环 / Tailscale CGNAT 自动归入共享 `lan` 雷达；公网设备按 NAT IP（IPv6 按 `/64`）哈希分组，不向对端暴露真实 IP。
- **跨公网 6 位配对码 & 永久配对**：一键生成 5 分钟有效的 6 位配对码；配对成功后双方本地浏览器保存 256-bit `pairKey`，重连通过 `SHA-256(pairKey)` 自动恢复发现（**无状态、零数据库、重启不丢配对**）。
- **临时共享房间**：输入 4–12 位字母数字房间码或打开 `/?room=CODE` 链接，即可临时跨网互传。
- **WebRTC P2P 直连加密**：`RTCPeerConnection` + 有序 `RTCDataChannel`（DTLS 端到端加密），`64 KiB` 分片 + `4 MiB / 1 MiB` SCTP 背压防手机浏览器爆内存。
- **文件、文件夹与文字全支持**：点击气泡发送文件、拖入文件夹自动递归读取并由内置零依赖 Store-ZIP（UTF-8 文件名）一键打包下载、支持纯文字与链接发送。
- **极简低耗 & 安全门禁**：Node.js + TypeScript 单服务，**运行时仅 1 个依赖（`ws`）**，待机约 30 MB 内存；可选 `ACCESS_PASSWORD` 访问口令（HMAC `HttpOnly` Cookie + 常量时间比对 + 按 IP 防爆破限流）。

## 快速启动

```bash
pnpm install
pnpm run build
pnpm start
```

默认监听 `http://127.0.0.1:3030`，打开两个浏览器标签页即可体验互传。

### 运行测试与校验

```bash
pnpm run typecheck
pnpm test
```

## 环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | 监听地址（容器内设 `0.0.0.0`） |
| `PORT` | `3030` | 监听端口 |
| `TRUST_PROXY` | `false` | 位于 Nginx 反代后时设为 `true`，以正确读取 `X-Forwarded-For` / `X-Real-IP` / `X-Forwarded-Proto` |
| `ACCESS_PASSWORD` | 空 | 非空时启用访问口令门禁（保护 `/` API 与 `/ws` 升级） |
| `SESSION_SECRET` | 随机生成 | 固定 HMAC 签名密钥（重启后保持已登录 Cookie 有效） |
| `ICE_SERVERS_JSON` | Google + Cloudflare STUN | 自定义 STUN/TURN 服务器 JSON 数组 |
| `MAX_PEERS_PER_IP` | `20` | 单 IP 最大并发 WebSocket 连接数 |

## Docker 部署

```bash
docker build -t drift:latest .
docker run -d --name drift -p 127.0.0.1:3030:3030 \
  -e TRUST_PROXY=true \
  -e HOST=0.0.0.0 \
  drift:latest
```

## Nginx 反向代理参考（`drop.cosmos-voyage.top:25443`）

```nginx
server {
    listen 25443 ssl;
    server_name drop.cosmos-voyage.top;

    # 沿用你的通配符证书配置
    # ssl_certificate     ...;
    # ssl_certificate_key ...;

    location / {
        proxy_pass http://127.0.0.1:3030;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
    }
}
```

## 开源协议

[MIT License](LICENSE)
