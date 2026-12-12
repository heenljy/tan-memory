# Docker

`Dockerfile` 只做一件事：把 `tan-memory mcp` 包成容器，供目录站点（Glama）跑自动化检查，也方便你在本地复现。

**它不是使用方式。** 用户不需要 Docker，`npx -y tan-memory mcp` 直接就能跑。

## 本地验证

```bash
docker build -t tan-memory -f docker/Dockerfile .

echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}' \
  | docker run --rm -i tan-memory
```

应当返回一行：

```json
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{"listChanged":false}},"serverInfo":{"name":"tan-memory","version":"0.2.4"}}}
```

然后进程保持驻留（等 stdin 下一行），这是正常的——MCP 是长连接协议。

## 几个约定

| 项 | 值 | 原因 |
|---|---|---|
| 基础镜像 | `node:22-alpine` | 包声明 `engines: node >=20`；alpine 体积小 |
| 版本 | `ARG VERSION=0.2.4` | 镜像可复现；发新版时一起改 |
| 记忆目录 | `ENV TAN_MEMORY_HOME=/data` | 挂在镜像层外，重建容器不丢数据 |
| 入口 | `ENTRYPOINT ["tan-memory", "mcp"]` | stdin/stdout 直接走 JSON-RPC |

## 注意

- **stdout 只能有 JSON-RPC。** 诊断日志走 stderr，容器里也是。任何往 stdout 打印的改动都会让客户端解析失败。
- **`/data` 要挂卷**才谈得上持久化，否则容器一删记忆就没了：

  ```bash
  docker run --rm -i -v "$PWD/memory:/data" tan-memory
  ```

- 容器里没有宿主会话日志，所以 `session_sync` / `session_search` 会是空的——这是已知限制，与容器无关。
