FROM tailscale/tailscale:v1.106.6 AS tailscale
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates iproute2 iptables openssl tmux \
    && npm install -g @earendil-works/pi-coding-agent@1.10.0
COPY --from=tailscale /usr/local/bin/tailscale* /usr/local/bin/
ENV PI_SKIP_VERSION_CHECK=1 TS_NO_LOGS_NO_SUPPORT=true PATH="/app/bin:${PATH}"
WORKDIR /app
COPY package.json .
COPY bin bin
COPY mesh mesh
COPY extensions extensions
COPY tests/headscale/model.mjs .
RUN mkdir -p /root/.pi/agent && echo '{"packages":["/app"],"defaultProvider":"fixture","defaultModel":"test"}' > /root/.pi/agent/settings.json
CMD ["tailscaled","--state=mem:","--tun=tailscale0"]
