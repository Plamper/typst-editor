# Digest pin: check `docker buildx imagetools inspect` for the tag below before release,
# Dependabot (docker ecosystem) bumps the pin automatically.
FROM python:3.15-slim@sha256:08a4c22c92b79ec821a7ad49768480039ee5b7accac3955228e75366e30abc8e AS web
WORKDIR /app
COPY web/ ./web/
COPY vendor/manifest.json ./vendor/
RUN python web/build.py

FROM python:3.15-slim@sha256:08a4c22c92b79ec821a7ad49768480039ee5b7accac3955228e75366e30abc8e
ARG TARGETARCH
ENV TYPST_VERSION=0.15.1
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# typst CLI for server-side view rendering (installed as root so /usr/local/bin/typst is 0755 for user app).
# Single layer: curl/xz only temporary (purge + apt lists cleanup at the end); git stays for the project Git mirror.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends curl ca-certificates xz-utils git; \
    case "${TARGETARCH:-amd64}" in \
      amd64) TYPST_TRIPLE="x86_64-unknown-linux-musl" ;; \
      arm64) TYPST_TRIPLE="aarch64-unknown-linux-musl" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/typst.tar.xz "https://github.com/typst/typst/releases/download/v${TYPST_VERSION}/typst-${TYPST_TRIPLE}.tar.xz"; \
    tar -xJf /tmp/typst.tar.xz -C /tmp; \
    install -m 0755 "/tmp/typst-${TYPST_TRIPLE}/typst" /usr/local/bin/typst; \
    rm -rf "/tmp/typst-${TYPST_TRIPLE}" /tmp/typst.tar.xz; \
    apt-get purge -y --auto-remove curl xz-utils; \
    rm -rf /var/lib/apt/lists/*; \
    typst --version
# Runtime contents: the backend, the backup and password reset scripts, the built frontend (FRONT_FILES in backend/routers/frontend.py) and vendor/
COPY backend/ ./backend/
COPY scripts/backup.py scripts/reset_password.py ./scripts/
COPY --from=web /app/index.html ./
COPY vendor-cm.js manifest.json icon.svg icon-192.png icon-512.png docker-entrypoint.sh ./
COPY vendor/ ./vendor/
ENV DATA_DIR=/app/data
ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1
EXPOSE 8978
RUN groupadd -r -g 999 app && useradd -r -u 999 -g 999 app && mkdir -p /app/data && chown app /app/data
RUN chmod +x ./docker-entrypoint.sh
USER 999:999
ENTRYPOINT ["sh", "./docker-entrypoint.sh"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD python -c "import os,urllib.request;urllib.request.urlopen('http://127.0.0.1:'+os.environ.get('PORT','8978')+'/healthz', timeout=4)"
# --workers 1 is required: sync.py keeps rooms in memory (rooms dict), more workers would split sessions.
# --no-proxy-headers: the app alone resolves X-Forwarded-For/Proto (TRUST_PROXY + FORWARDED_ALLOW_IPS,
# backend/services/proxy.py); uvicorn rewriting the peer first would make the app's peer check see the client.
# FORWARDED_ALLOW_IPS (default loopback) must cover the proxy IP, else X-Forwarded-For/Proto is ignored
# (e.g. FORWARDED_ALLOW_IPS=172.16.0.0/12 behind compose/Caddy on a bridge network).
CMD ["sh", "-c", "uvicorn backend.main:app --host \"${HOST:-0.0.0.0}\" --port ${PORT:-8978} --workers 1 --no-proxy-headers"]
