# Update and install basic packages
sudo apt-get update && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y build-essential jq wget curl

# Upgrade all packages to latest versions
echo "=== Upgrading all packages to latest versions ==="
sudo DEBIAN_FRONTEND=noninteractive apt-get upgrade -y
echo "✅ All packages upgraded to latest versions"
