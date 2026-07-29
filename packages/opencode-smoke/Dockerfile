FROM node:24-bookworm-slim

RUN npm install --global opencode-ai@1.18.9 \
  && mkdir -p /data /workspace

ENV HOME=/tmp/opencode-home \
    XDG_DATA_HOME=/data \
    XDG_CONFIG_HOME=/tmp/opencode-config \
    XDG_STATE_HOME=/tmp/opencode-state

WORKDIR /workspace
EXPOSE 4096

CMD ["opencode", "serve", "--hostname=0.0.0.0", "--port=4096"]
