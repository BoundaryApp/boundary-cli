# Setup UFW
echo "=== Configuring UFW ==="
ufw allow OpenSSH
__BOUNDARY_UFW_PORTS__
ufw --force enable
echo "✅ UFW enabled"
