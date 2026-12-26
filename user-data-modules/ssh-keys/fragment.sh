# Robust SSH key handling - collect and merge authorized_keys from multiple sources
echo "Setting up SSH access for ${sudo_username}..."

# Function to safely read authorized_keys file
read_authorized_keys() {
    local file="$1"
    if [ -f "$file" ] && [ -r "$file" ]; then
        cat "$file" | grep -v '^#' | grep -v '^$' | sort -u
    fi
}

# Function to write authorized_keys with proper permissions (reads stdin)
write_authorized_keys() {
    local file="$1"
    sudo tee "$file" > /dev/null
    sudo chmod 600 "$file"
}

# Function to validate SSH key format (POSIX-compatible)
validate_ssh_key() {
    local key="$1"
    case "$key" in
        ssh-rsa\ *|ssh-ed25519\ *|ecdsa-sha2-nistp256\ *|ecdsa-sha2-nistp384\ *|ecdsa-sha2-nistp521\ *)
            return 0 ;;
        *)
            return 1 ;;
    esac
}

# sshd settings for every host: keys only, and root by key only (migrate connects as root).
# options.ssh-keys.allow_password turns password logins back on for non-root users.
SSHD_DIR=/etc/ssh
SSH_PASSWORD_AUTH="__BOUNDARY_SSH_PASSWORD_AUTH__"

# Write the settings to sshd_config.d/00-key-only.conf and check that sshd applies them.
# sshd keeps the first value it reads for each option and reads sshd_config.d/*.conf from the
# Include at the top of sshd_config, so this file wins over cloud-init's 50-cloud-init.conf and
# over anything in sshd_config itself. If sshd doesn't apply them, SSH is stopped and this
# returns non-zero: the provider's console is the way in, not an SSH that takes passwords.
harden_sshd() {
    local dropin="$SSHD_DIR/sshd_config.d/00-key-only.conf"
    local effective want

    sudo mkdir -p "$SSHD_DIR/sshd_config.d" /run/sshd
    # Ubuntu before 21.04 has no Include line; sshd only reads sshd_config.d through it.
    if ! grep -qE '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/\*\.conf' "$SSHD_DIR/sshd_config"; then
        { echo 'Include /etc/ssh/sshd_config.d/*.conf'; cat "$SSHD_DIR/sshd_config"; } > /tmp/boundary-sshd_config
        sudo mv /tmp/boundary-sshd_config "$SSHD_DIR/sshd_config"
    fi

    {
        echo "# Written by boundary's ssh-keys module at first boot."
        echo "PermitRootLogin prohibit-password"
        echo "PasswordAuthentication $SSH_PASSWORD_AUTH"
        echo "KbdInteractiveAuthentication no"
        echo "PubkeyAuthentication yes"
        if [ "$SSH_PASSWORD_AUTH" = "no" ]; then
            echo "AuthenticationMethods publickey"
        fi
        echo "LogLevel VERBOSE"
    } | sudo tee "$dropin" > /dev/null
    sudo chmod 644 "$dropin"

    if ! sudo sshd -t; then
        echo "❌ sshd rejects its configuration; stopping SSH. Use the provider's console to fix it."
        sudo systemctl stop ssh.socket ssh
        return 1
    fi

    effective="$(sudo sshd -T 2>/dev/null)"
    for want in \
        'permitrootlogin (prohibit-password|without-password)' \
        "passwordauthentication $SSH_PASSWORD_AUTH" \
        'kbdinteractiveauthentication no'; do
        if ! echo "$effective" | grep -qxE "$want"; then
            echo "❌ sshd does not apply '$want' (another file sets it first); stopping SSH. Use the provider's console to fix it."
            echo "$effective" | grep -E '^(permitrootlogin|passwordauthentication|kbdinteractiveauthentication) '
            sudo systemctl stop ssh.socket ssh
            return 1
        fi
    done

    sudo systemctl restart ssh
    sudo systemctl enable ssh
    echo "✅ sshd: key-only logins, root by key only, password authentication $SSH_PASSWORD_AUTH"
}

# Collect SSH keys from multiple sources
SSH_KEYS=""

# 1. Check if SSH public key was provided via user data
if [ -n "${ssh_public_key}" ] && [ "${ssh_public_key}" != "\${ssh_public_key}" ]; then
    echo "Adding provided SSH public key..."
    if validate_ssh_key "${ssh_public_key}"; then
        SSH_KEYS="${ssh_public_key}"$'\n'
        echo "✅ Valid SSH key format detected"
    else
        echo "⚠️  Warning: Provided SSH key may not be in valid format"
        SSH_KEYS="${ssh_public_key}"$'\n'
    fi
else
    echo "No SSH public key provided via user data variables"
fi

# 2. Check root user's authorized_keys
if [ -f "/root/.ssh/authorized_keys" ]; then
    echo "Found authorized_keys in root user, adding keys..."
    ROOT_KEYS=$(read_authorized_keys "/root/.ssh/authorized_keys")
    if [ -n "$ROOT_KEYS" ]; then
        SSH_KEYS="${SSH_KEYS}${ROOT_KEYS}"$'\n'
        echo "✅ Added $(echo "$ROOT_KEYS" | wc -l) keys from root user"
    fi
fi

# 3. Check ubuntu user's authorized_keys
if [ -f "/home/ubuntu/.ssh/authorized_keys" ]; then
    echo "Found authorized_keys in ubuntu user, adding keys..."
    UBUNTU_KEYS=$(read_authorized_keys "/home/ubuntu/.ssh/authorized_keys")
    if [ -n "$UBUNTU_KEYS" ]; then
        SSH_KEYS="${SSH_KEYS}${UBUNTU_KEYS}"$'\n'
        echo "✅ Added $(echo "$UBUNTU_KEYS" | wc -l) keys from ubuntu user"
    fi
fi

# 4. Check for any other common user directories
for user_dir in /home/*; do
    if [ -d "$user_dir" ] && [ "$user_dir" != "/home/${sudo_username}" ]; then
        user_auth_keys="$user_dir/.ssh/authorized_keys"
        if [ -f "$user_auth_keys" ]; then
            username=$(basename "$user_dir")
            echo "Found authorized_keys in $username user, adding keys..."
            USER_KEYS=$(read_authorized_keys "$user_auth_keys")
            if [ -n "$USER_KEYS" ]; then
                SSH_KEYS="${SSH_KEYS}${USER_KEYS}"$'\n'
                echo "✅ Added $(echo "$USER_KEYS" | wc -l) keys from $username user"
            fi
        fi
    fi
done

# 5. Without a key nobody can log in once passwords are off, so stop here.
if [ -z "$(echo "$SSH_KEYS" | grep -v '^$')" ]; then
    echo "❌ ERROR: No SSH keys found (ssh_public_key is empty and no user has authorized_keys)."
    echo "   Set ssh_public_key in .env.user_data or attach an SSH key at the provider."
    exit 1
fi

echo "Writing authorized_keys file for ${sudo_username}..."
echo "$SSH_KEYS" | grep -v '^$' | sort -u | write_authorized_keys "/home/${sudo_username}/.ssh/authorized_keys"

sudo chown -R ${sudo_username}:${sudo_username} /home/${sudo_username}/.ssh
sudo chmod 700 /home/${sudo_username}/.ssh
sudo chmod 600 /home/${sudo_username}/.ssh/authorized_keys

KEY_COUNT=$(grep -v '^#' /home/${sudo_username}/.ssh/authorized_keys | grep -v '^$' | wc -l)
echo "✅ SSH setup complete: $KEY_COUNT unique SSH keys configured for ${sudo_username}"

echo "Configuring SSH service..."
harden_sshd || exit 1

# boundary's host registry. Created here so update and sync-files can write it when they
# connect as ${sudo_username} rather than root.
sudo install -d -m 1777 /var/lib/boundary/projects

echo "SSH setup completed at $(date)" > /var/log/ssh-setup.log
echo "User: ${sudo_username}" >> /var/log/ssh-setup.log
echo "Keys configured: $KEY_COUNT" >> /var/log/ssh-setup.log
echo "Password authentication: $SSH_PASSWORD_AUTH" >> /var/log/ssh-setup.log
echo "SSH service status: $(systemctl is-active ssh)" >> /var/log/ssh-setup.log
