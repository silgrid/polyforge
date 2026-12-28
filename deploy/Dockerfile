FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY aihub /aihub
VOLUME /data
EXPOSE 8080
ENTRYPOINT ["/aihub", "-data-dir", "/data", "-listen", ":8080"]
