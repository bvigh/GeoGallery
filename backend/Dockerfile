FROM golang:1.26-alpine AS builder
WORKDIR /app

RUN apk add --no-cache git

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -o server ./cmd/server

FROM alpine:3.25
# ffmpeg probes and transcodes videos; vips-tools and vips-heif make the tiles and previews (#98),
# HEIC included. The backend runs them as commands, so it stays CGO_ENABLED=0.
RUN apk add --no-cache ca-certificates tzdata ffmpeg vips-tools vips-heif
WORKDIR /app

COPY --from=builder /app/server .
COPY --from=builder /app/migrations ./migrations
COPY --from=builder /app/camera-rules.json .

EXPOSE 8080
ENTRYPOINT ["./server"]
