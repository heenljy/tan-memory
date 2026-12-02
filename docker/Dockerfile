# Glama builds this image and talks to the server over stdio.
#
# This file is not an install path for users — `npx -y tan-memory mcp` works directly.
# It exists so directory listings (Glama) can run automated safety and quality checks
# against the real server, and so anyone can reproduce that check locally:
#
#   docker build -t tan-memory -f docker/Dockerfile .
#   echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}' \
#     | docker run --rm -i tan-memory

FROM node:22-alpine

# Pin the version so the image is reproducible. Bump alongside releases.
ARG VERSION=0.3.0
RUN npm install -g tan-memory@${VERSION}

# Memory lives outside the image layer so it survives a rebuild or a fresh container.
ENV TAN_MEMORY_HOME=/data
RUN mkdir -p /data

# stdin/stdout stay attached: stdout carries JSON-RPC only, diagnostics go to stderr.
ENTRYPOINT ["tan-memory", "mcp"]
