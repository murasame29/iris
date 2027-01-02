FROM golang:1.27.5@sha256:3e9fdd830830e9c6005d172aefd8a14aa1fd193c9975c6cb244b7810173f6d1a AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY api/ api/
COPY cmd/ cmd/
COPY internal/ internal/
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags="-s -w" -o /out/ ./cmd/controller ./cmd/api

# controlled fixer は Git の HTTP(S) transport を呼ぶ。シェルは含めない。
RUN set -eu; \
    mkdir -p /out/usr/share/git-core/templates; \
    cp -a --parents /usr/bin/git /usr/lib/git-core/git-remote-http /usr/lib/git-core/git-remote-https /out/; \
    ldd /usr/bin/git /usr/lib/git-core/git-remote-http \
      | awk '$2 == "=>" && $3 ~ /^\// { print $3 } $1 ~ /^\// && $2 ~ /^\(/ { print $1 }' \
      | sort -u | xargs cp -L --parents -t /out/

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=build /out/ /
USER 65532:65532
CMD ["/controller"]
