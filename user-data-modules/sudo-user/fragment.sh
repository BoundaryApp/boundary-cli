# Add sudo user (must exist before fish chsh, docker group, and SSH setup)
echo "=== Creating sudo user ${sudo_username} ==="
sudo adduser --disabled-password --gecos "" ${sudo_username}
# sudo_password_hash is a SHA-512 crypt hash that boundary computes from sudo_password, so the
# password itself is never in user_data. Single quotes keep the hash's $ signs literal.
if [ -n '${sudo_password_hash}' ]; then
  echo '${sudo_username}:${sudo_password_hash}' | sudo chpasswd -e
else
  echo "No sudo_password set; ${sudo_username} has no password (sudo will not work)"
fi
sudo usermod -aG sudo ${sudo_username}
sudo mkdir -p /home/${sudo_username}/.ssh
sudo chown -R ${sudo_username}:${sudo_username} /home/${sudo_username}/.ssh
sudo chmod 700 /home/${sudo_username}/.ssh
echo "✅ Created sudo user ${sudo_username}"
