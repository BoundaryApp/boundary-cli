# Install Node.js
echo "=== Installing Node.js __BOUNDARY_NODE_VERSION__.x ==="
curl -fsSL https://deb.nodesource.com/setup___BOUNDARY_NODE_VERSION__.x | sudo -E bash -
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs
echo "✅ Node.js installed: $(node --version 2>/dev/null || echo unknown)"
