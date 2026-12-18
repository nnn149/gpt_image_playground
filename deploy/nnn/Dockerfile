# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM node:24-alpine AS frontend
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ARG VITE_DEFAULT_API_URL
ARG VITE_GATEWAY_PRESETS=true
RUN npm run build -- --config server/vite.config.ts

FROM mcr.microsoft.com/dotnet/sdk:11.0.101-resolute-aot AS backend
WORKDIR /src/server
COPY server/ ./
RUN dotnet publish -c Release -o /app/publish

FROM mcr.microsoft.com/dotnet/runtime-deps:11.0.1-resolute AS runtime
WORKDIR /app
COPY --from=backend /app/publish/ ./
COPY --from=frontend /src/dist/ ./wwwroot/
ENV ASPNETCORE_HTTP_PORTS=8080
EXPOSE 8080
RUN mkdir -p /app/data/archive && chown "$APP_UID" /app/data/archive && chmod 700 /app/data/archive
USER $APP_UID
ENTRYPOINT ["/app/Playground.Server"]
