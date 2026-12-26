# Provider-agnostic external volume setup
# Detects if a volume is already mounted; otherwise mounts manually.

VOLUME_MOUNT_DIR="${volume_name}"
echo "Target volume mount directory: $VOLUME_MOUNT_DIR"

mkdir -p /etc/boundary
echo "$VOLUME_MOUNT_DIR" > /etc/boundary/volume_path

is_mount_point() {
    local dir="$1"
    if [ -d "$dir" ] && mountpoint -q "$dir" 2>/dev/null; then
        return 0
    else
        return 1
    fi
}

find_mounted_volume() {
    local root_dev=$(df / | awk 'NR==2 {print $1}')
    local mounted_volumes_array=()

    while IFS= read -r line; do
        local mount_point=$(echo "$line" | awk '{print $6}')
        local device=$(echo "$line" | awk '{print $1}')

        if [ "$device" != "$root_dev" ] && [ "${mount_point#/mnt/}" != "$mount_point" ]; then
            mounted_volumes_array+=("$mount_point")
        fi
    done <<EOF
$(mount | grep -E '/mnt/')
EOF

    echo "${mounted_volumes_array[@]}"
}

find_provider_volume() {
    local provider="${cloud_provider}"

    case "$provider" in
        "digitalocean")
            local expected_mount="/mnt/${project_name}_${environment}_volume"
            if mountpoint -q "$expected_mount" 2>/dev/null; then
                echo "$expected_mount"
                return 0
            fi
            ;;
        "vultr")
            local expected_mount="/mnt/${project_name}-${environment}-volume"
            if mountpoint -q "$expected_mount" 2>/dev/null; then
                echo "$expected_mount"
                return 0
            fi
            ;;
        "aws")
            for mount_point in "/mnt/ebs" "/mnt/data" "/mnt/volume"; do
                if mountpoint -q "$mount_point" 2>/dev/null; then
                    echo "$mount_point"
                    return 0
                fi
            done
            ;;
        "oci")
            for mount_point in "/mnt/volume" "/mnt/data" "/dev/oracleoci/oraclevdb"; do
                if mountpoint -q "$mount_point" 2>/dev/null; then
                    echo "$mount_point"
                    return 0
                fi
            done
            ;;
        "azure")
            for mount_point in "/mnt/azure" "/mnt/data" "/mnt/volume"; do
                if mountpoint -q "$mount_point" 2>/dev/null; then
                    echo "$mount_point"
                    return 0
                fi
            done
            ;;
        "gcp")
            for mount_point in "/mnt/disk" "/mnt/data" "/mnt/volume"; do
                if mountpoint -q "$mount_point" 2>/dev/null; then
                    echo "$mount_point"
                    return 0
                fi
            done
            ;;
        "scaleway")
            for mount_point in "/mnt/volume" "/mnt/data"; do
                if mountpoint -q "$mount_point" 2>/dev/null; then
                    echo "$mount_point"
                    return 0
                fi
            done
            ;;
        "hetzner")
            for dir in /mnt/HC_Volume_*; do
                if [ -d "$dir" ] && mountpoint -q "$dir" 2>/dev/null; then
                    echo "$dir"
                    return 0
                fi
            done
            for mount_point in "/mnt/volume" "/mnt/data" "/mnt/storage"; do
                if mountpoint -q "$mount_point" 2>/dev/null; then
                    echo "$mount_point"
                    return 0
                fi
            done
            ;;
        *)
            for mount_point in "/mnt/volume" "/mnt/data" "/mnt/storage"; do
                if mountpoint -q "$mount_point" 2>/dev/null; then
                    echo "$mount_point"
                    return 0
                fi
            done
            ;;
    esac

    find_mounted_volume
}

# Scaleway SBS volumes, the root volume included, appear as /dev/disk/by-id/scsi-0SCW_sbs_volume-<uuid>.
# Print the first one that isn't the root disk and has nothing mounted. $1 is the by-id directory.
scaleway_volume_device() {
    local by_id="$1" root_src root_disk link dev
    root_src=$(findmnt -no SOURCE / 2>/dev/null || true)
    root_disk=$(lsblk -no PKNAME "$root_src" 2>/dev/null | head -1 || true)
    for link in "$by_id"/scsi-0SCW_sbs_volume-*; do
        [ -e "$link" ] || continue
        case "$link" in *-part[0-9]*) continue ;; esac
        dev=$(readlink -f "$link")
        [ "$(basename "$dev")" = "$root_disk" ] && continue
        [ "$dev" = "$root_src" ] && continue
        if lsblk -no MOUNTPOINTS "$dev" 2>/dev/null | grep -q .; then continue; fi
        echo "$dev"
        return 0
    done
}

manual_mount_volume() {
    echo "No automatically mounted volume found. Attempting manual mount..."

    local device=""
    local provider="${cloud_provider}"

    case "$provider" in
        "aws")
            device=$(lsblk -o NAME,MOUNTPOINTS | grep -E '^xvdf\s*$|^xvdg\s*$|^xvdh\s*$|^sdf\s*$|^sdg\s*$|^sdh\s*$' | awk '{print "/dev/"$1}' | head -1)
            ;;
        "oci")
            if [ -e "/dev/oracleoci/oraclevdb" ]; then
                device="/dev/oracleoci/oraclevdb"
            else
                device=$(lsblk -o NAME,MOUNTPOINTS | grep -E '^sdb\s*$|^sdc\s*$|^sdd\s*$' | awk '{print "/dev/"$1}' | head -1)
            fi
            ;;
        "azure"|"gcp"|"hetzner")
            device=$(lsblk -o NAME,MOUNTPOINTS | grep -E '^sdb\s*$|^sdc\s*$|^sdd\s*$|^sde\s*$|^sdf\s*$' | awk '{print "/dev/"$1}' | head -1)
            if [ -z "$device" ]; then
                device=$(lsblk -o NAME,MOUNTPOINTS | grep -E '^vdb\s*$|^vdc\s*$|^vdd\s*$' | awk '{print "/dev/"$1}' | head -1)
            fi
            ;;
        "scaleway")
            device=$(scaleway_volume_device /dev/disk/by-id)
            if [ -z "$device" ]; then
                device=$(lsblk -o NAME,MOUNTPOINTS | grep -E '^vdb\s*$|^vdc\s*$|^vdd\s*$|^vde\s*$' | awk '{print "/dev/"$1}' | head -1)
            fi
            ;;
        "vultr"|"digitalocean")
            device=$(lsblk -o NAME,MOUNTPOINTS | grep -E '^vdb\s*$|^vdc\s*$|^vdd\s*$|^vde\s*$' | awk '{print "/dev/"$1}' | head -1)
            ;;
        *)
            device=$(lsblk -o NAME,MOUNTPOINTS | grep -E '^vdb\s*$|^vdc\s*$|^sdb\s*$|^sdc\s*$' | awk '{print "/dev/"$1}' | head -1)
            if [ -z "$device" ]; then
                device=$(lsblk -o NAME,MOUNTPOINTS | grep -E '^nvme[1-9]+n[0-9]+\s*$' | awk '{print "/dev/"$1}' | head -1)
            fi
            ;;
    esac

    if [ -z "$device" ]; then
        local root_device=$(lsblk -o NAME,MOUNTPOINTS | grep ' /$' | awk '{print $1}' | sed 's/[0-9]*$//' )
        device=$(lsblk -o NAME,MOUNTPOINTS | grep -v "$root_device" | grep -E '^[a-z]+[a-z][0-9]*\s*$' | awk '{print "/dev/"$1}' | head -1)
    fi

    if [ -n "$device" ]; then
        echo "Found block device: $device"

        local filesystem=$(blkid -o value -s TYPE "$device" 2>/dev/null)
        if [ -z "$filesystem" ]; then
            echo "Formatting $device with ext4 filesystem..."
            mkfs.ext4 "$device"
        else
            echo "Device $device already has filesystem: $filesystem"
        fi

        mkdir -p "$VOLUME_MOUNT_DIR"
        mount "$device" "$VOLUME_MOUNT_DIR"

        if ! grep -q "$device $VOLUME_MOUNT_DIR" /etc/fstab; then
            echo "$device $VOLUME_MOUNT_DIR ext4 defaults,nofail,discard,noatime 0 2" >> /etc/fstab
        fi

        echo "Successfully mounted $device to $VOLUME_MOUNT_DIR"
        return 0
    else
        echo "ERROR: No suitable block device found for manual mounting"
        echo "Available block devices:"
        lsblk -o NAME,SIZE,TYPE,MOUNTPOINTS
        return 1
    fi
}

echo "=== Volume Setup ==="

if is_mount_point "$VOLUME_MOUNT_DIR"; then
    echo "✅ Volume already mounted at target directory: $VOLUME_MOUNT_DIR"
    MOUNTED_VOLUME_DIR="$VOLUME_MOUNT_DIR"
else
    echo "Target directory is not a mount point: $VOLUME_MOUNT_DIR"

    PROVIDER_VOLUME=$(find_provider_volume)
    if [ -n "$PROVIDER_VOLUME" ]; then
        echo "✅ Found ${cloud_provider} volume: $PROVIDER_VOLUME"
        MOUNTED_VOLUME_DIR="$PROVIDER_VOLUME"
    else
        MOUNTED_VOLUMES_ARRAY=($(find_mounted_volume))

        if [ ${#MOUNTED_VOLUMES_ARRAY[@]} -gt 0 ]; then
            echo "✅ Found automatically mounted volume(s): ${MOUNTED_VOLUMES_ARRAY[*]}"
            MOUNTED_VOLUME_DIR="${MOUNTED_VOLUMES_ARRAY[0]}"
        else
            echo "No automatically mounted volumes found"

            if manual_mount_volume; then
                MOUNTED_VOLUME_DIR="$VOLUME_MOUNT_DIR"
            else
                echo "❌ Failed to mount volume. Proceeding without external storage."
                MOUNTED_VOLUME_DIR="/opt/boundary-data"
                mkdir -p "$MOUNTED_VOLUME_DIR"
            fi
        fi
    fi
fi

echo "=== Setting Volume Ownership ==="
chown -R ${sudo_username}:${sudo_username} "$MOUNTED_VOLUME_DIR"
echo "✅ Set volume ownership to ${sudo_username}:${sudo_username}"

echo "=== Final Volume Status ==="
echo "Volume directory: $MOUNTED_VOLUME_DIR"
mount | grep -E "$MOUNTED_VOLUME_DIR" || echo 'Not mounted (using local directory)'
ls -la "$MOUNTED_VOLUME_DIR"

echo "$MOUNTED_VOLUME_DIR" > /etc/boundary/volume_path
echo "Volume path saved to /etc/boundary/volume_path: $MOUNTED_VOLUME_DIR"
