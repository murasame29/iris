FROM docker.io/library/node:24.11.1-alpine@sha256:682368d8253e0c3364b803956085c456a612d738bd635926d73fa24db3ce53d7
ARG REVISION
LABEL org.opencontainers.image.source=https://github.com/murasame29/iris \
      org.opencontainers.image.revision=${REVISION}
WORKDIR /app
COPY . .
RUN test "$(cat REVISION)" = "$REVISION" && test -s apps/web/dist/index.html
USER 10001:10001
RUN node --input-type=module -e 'await import("./apps/resident/server.ts");await import("./apps/resident/workspace.ts")'
ENTRYPOINT ["node", "apps/resident/server.ts"]
