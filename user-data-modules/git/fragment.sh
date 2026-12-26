# Install git
echo "=== Installing git ==="
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y git
echo "✅ git installed: $(git --version 2>/dev/null || echo unknown)"
