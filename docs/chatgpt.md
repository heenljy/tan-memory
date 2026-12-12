# 让 ChatGPT 用上 tan-memory

ChatGPT 的自定义连接器**从 OpenAI 侧发起请求**，连不到你本机的 stdio 进程。所以这条路需要三个东西：

1. 一个公网可达的 **HTTPS 端点**（Streamable HTTP 传输）
2. **Bearer 鉴权**（端点公开，没鉴权等于把记忆库公开）
3. 一台上网的机器跑着它 —— 本机 + 隧道，或一台 VPS

> 状态：`tan-memory serve` 随 0.3.0 提供。0.3.0 之前从仓库源码跑。

---

## 架构

```
ChatGPT ──HTTPS──► mcp.example.com（Caddy，自动签 TLS）
                        │  转发到 127.0.0.1:37600
                        ▼
                   tan-memory serve（systemd 常驻）
                        └─ TAN_MEMORY_HOME=/var/lib/tan-memory
```

`.well-known` 之类都不用配，就一个端点 `/mcp`。

## 一、VPS 上装

以 Debian / Ubuntu 为例，`root` 操作：

```bash
# Node 20+
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs
node -v

# 取代码（或 npm i -g tan-memory，0.3.0 之后）
cd /opt
git clone https://github.com/heenljy/tan-memory.git
cd tan-memory

# 记忆库目录：独立一份，只放 GPT 那边的内容
mkdir -p /var/lib/tan-memory
```

**别把已有的私人记忆库放进来。** 这个端点在公网，检索结果会进 OpenAI 的上下文——开一个空的、专用的库。

## 二、生成令牌

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

把输出存好，ChatGPT 那边要用，`systemd` 里也要用。

## 三、systemd 服务

`/etc/systemd/system/tan-memory.service`：

```ini
[Unit]
Description=tan-memory MCP over HTTP
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/tan-memory
Environment=TAN_MEMORY_HOME=/var/lib/tan-memory
Environment=MCP_HTTP_HOST=127.0.0.1
Environment=MCP_HTTP_PORT=37600
Environment=MCP_HTTP_PATH=/mcp
# 令牌放独立文件，别写进这个 unit
EnvironmentFile=/etc/tan-memory.env
ExecStart=/usr/bin/node adapters/mcp-http.js
Restart=always
RestartSec=3
User=www-data
Group=www-data

[Install]
WantedBy=multi-user.target
```

`/etc/tan-memory.env`（权限 `600`）：

```
MCP_HTTP_TOKEN=把刚才生成的令牌粘这里
```

```bash
chown -R www-data:www-data /var/lib/tan-memory
chmod 600 /etc/tan-memory.env
systemctl daemon-reload
systemctl enable --now tan-memory
systemctl status tan-memory --no-pager
```

日志里应出现：

```
[tan-memory] MCP over Streamable HTTP listening on 127.0.0.1:37600/mcp
[tan-memory] 14 tools
```

## 四、Caddy 反代 + 自动 TLS

```bash
apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list
apt-get update && apt-get install -y caddy
```

`/etc/caddy/Caddyfile`：

```
mcp.example.com {
    reverse_proxy 127.0.0.1:37600
}
```

把 `mcp.example.com` 换成你的子域，**A 记录指向这台 VPS**，然后：

```bash
systemctl reload caddy
```

Caddy 会自动申请 Let's Encrypt 证书。域名解析生效后一分钟内就能访问。

> 反代要注意：不要剥掉 `Authorization` 头，也不要改写 `Mcp-Session-Id`。Caddy 默认原样转发，不用额外配置。

## 五、验证

```bash
# 401 = 鉴权生效
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://mcp.example.com/mcp \
  -H 'content-type: application/json' -d '{}'

# 200 + 会话 id = 通了
curl -s -D- -X POST https://mcp.example.com/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -H "authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

应当看到 `mcp-session-id` 响应头，以及：

```json
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{"listChanged":false}},"serverInfo":{"name":"tan-memory","version":"0.3.0"}}}
```

再列一下工具：

```bash
curl -s -X POST https://mcp.example.com/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -H "authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | head -c 300
```

## 六、接到 ChatGPT

ChatGPT 侧（Settings → Connectors → 自定义连接器 / Developer mode）填：

| 字段 | 值 |
|---|---|
| URL | `https://mcp.example.com/mcp` |
| 认证 | Bearer token，填上一步生成的令牌 |

**注意**：不同套餐/版本对这个入口的叫法和可用性不一样。如果找不到「自定义连接器」，说明当前账号没有这个能力，这条路暂时走不了——不是 tan-memory 的问题。

## 七、安全边界（必须清楚）

| 面 | 现状 |
|---|---|
| 传输 | HTTPS，Caddy 自动签证书 |
| 鉴权 | Bearer token，常量时间比较，未设置就**拒绝启动** |
| Origin | 校验，防 DNS rebinding；白名单由 `MCP_HTTP_ALLOW_ORIGINS` 控制，非浏览器客户端（不带 Origin）放行 |
| 绑定 | 默认 `127.0.0.1`，只在反代后面；要直接对外才改 `MCP_HTTP_HOST=0.0.0.0` |
| 数据 | 检索结果会进 OpenAI 的上下文——**记忆库内容会离开这台机器** |
| 记忆库 | 明文 Markdown/JSONL，靠文件权限保护 |

**强烈建议**：GPT 用独立的 `TAN_MEMORY_HOME`，别和本机的私人库共用。哪怕共用，也先把 scope 清一遍。

## 八、生产建议

- **只读**：如果只是让 GPT 检索、不让它写，可以在 `adapters/mcp-http.js` 里把 `memory_add` / `memory_summarize` / `journal_write` / `memory_forget` 从工具表里滤掉。（目前还没做开关，需要的话提 issue。）
- **限流**：Caddy 层加 `rate_limit`，防令牌被刷。
- **备份**：`/var/lib/tan-memory` 定时打包，和本机库分开存。
- **吊销**：换 `MCP_HTTP_TOKEN` 后 `systemctl restart tan-memory` 即可，旧令牌立刻失效。

## 九、不推荐的做法

- **把端点绑 `0.0.0.0` 又不开防火墙** —— 令牌泄露就是全泄露。
- **用明文 HTTP** —— ChatGPT 只接受 HTTPS 端点。
- **把私人记忆库直接搬上 VPS** —— 先问自己：这些内容进 OpenAI 上下文能接受吗。
