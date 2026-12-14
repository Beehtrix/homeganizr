# Build context is the repository root.
FROM golang:1.27.5-alpine AS build
WORKDIR /src
COPY backend/go.mod backend/go.sum ./
RUN go mod download
COPY backend/ ./
ARG VERSION=dev
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/homeganizr ./cmd/homeganizr

FROM gcr.io/distroless/static-debian13:nonroot
COPY --from=build /out/homeganizr /homeganizr
EXPOSE 8080
ENTRYPOINT ["/homeganizr"]
CMD ["serve"]
