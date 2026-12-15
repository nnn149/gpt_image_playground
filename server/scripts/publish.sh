#!/bin/sh
set -eu

server_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
repo_dir=$(dirname -- "$server_dir")

case "$(uname -s)" in
  Darwin) platform=osx ;;
  Linux) platform=linux ;;
  *) printf '%s\n' '本机发布支持 macOS 和 Linux' >&2; exit 1 ;;
esac

case "$(uname -m)" in
  arm64|aarch64) arch=arm64 ;;
  x86_64|amd64) arch=x64 ;;
  *) printf '%s\n' '本机发布支持 arm64 和 x64' >&2; exit 1 ;;
esac

rid=$platform-$arch
artifacts=$server_dir/artifacts
output=$artifacts/$rid
mkdir -p "$artifacts"
stage=$(mktemp -d "$artifacts/.publish.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT

cd "$repo_dir"
npm ci
npm run build -- --config server/vite.config.ts

cd "$server_dir"
dotnet publish -c Release -r "$rid" -o "$stage"
mkdir -p "$stage/wwwroot"
cp -R "$repo_dir/dist/." "$stage/wwwroot/"

rm -rf -- "$output"
mv -- "$stage" "$output"
printf '\n发布目录 %s\n' "$output"
