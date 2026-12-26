# Runs on the server as root. Prints every path under the volume and /srv/site with its type,
# mode, owner, link count, symlink target and size, the sha256 of every file, and the extra
# file's metadata. The writer's ticks.log is left out: it keeps growing.
set -euo pipefail
V="$(docker volume inspect -f '{{.Mountpoint}}' app_appdata)"
for d in "$V" /srv/site; do
  echo "== $([ "$d" = "$V" ] && echo volume || echo "$d")"
  cd "$d"
  find . -path ./live -prune -o -printf '%p|%y|%m|%U:%G|%n|%l|%s\n' | LC_ALL=C sort
  find . -path ./live -prune -o -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
done
echo "== extra"
stat -c '%n|%a|%U:%G|%s' /opt/app/secret.env
sha256sum /opt/app/secret.env
echo "== hard link"
[ "$V/original.txt" -ef "$V/hardlink.txt" ] && echo "original.txt and hardlink.txt share an inode"
