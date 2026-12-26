# Install and start Docker
echo "=== Installing Docker ==="
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io
sudo systemctl start docker
sudo systemctl enable docker
sudo usermod -aG docker ${sudo_username}
echo "✅ Docker installed and enabled for ${sudo_username}"
