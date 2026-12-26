# Runs on the server as root. Loads the test data: about 300 MB of random blobs, a hard-link
# pair, a relative symlink, a 0600 file owned by uid 1234 and 200 small files in the volume;
# files owned by uid 1234 and a symlink in /srv/site; and the extra_paths file.
set -euo pipefail
V="$(docker volume inspect -f '{{.Mountpoint}}' app_appdata)"
mkdir -p "$V/blobs" "$V/nested/deep"
for i in $(seq -w 1 30); do head -c 10M /dev/urandom > "$V/blobs/blob-$i.bin"; done
echo "original" > "$V/original.txt"
ln "$V/original.txt" "$V/hardlink.txt"
ln -s original.txt "$V/symlink.txt"
echo "private" > "$V/private.txt"
chown 1234:1234 "$V/private.txt"
chmod 0600 "$V/private.txt"
for i in $(seq 1 200); do echo "$i" > "$V/nested/deep/f$i"; done
chown -R 1234:1234 "$V/nested"

echo "site-$1" > /srv/site/index.html
mkdir -p /srv/site/assets
head -c 1M /dev/urandom > /srv/site/assets/app.bin
ln -s ../index.html /srv/site/assets/index-link.html
chown -R 1234:1234 /srv/site/assets
chmod 0640 /srv/site/assets/app.bin

umask 077
echo "SECRET=$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')" > /opt/app/secret.env
