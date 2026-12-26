# Persistent swapfile (helps low-memory Docker builds)
echo "=== Configuring swap (__BOUNDARY_SWAP_SIZE__) ==="

if swapon --show 2>/dev/null | grep -q .; then
  echo "ℹ️  Swap already active — skipping swapfile setup"
elif [ -e /swapfile ]; then
  echo "=== Enabling existing /swapfile ==="
  chmod 600 /swapfile
  if swapon /swapfile; then
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
    echo "✅ Existing /swapfile enabled"
  else
    echo "⚠️  /swapfile exists but swapon failed — skipping"
  fi
else
  AVAIL_KB=$(df -Pk / | awk 'NR==2 {print $4}')
  # Require size + 1 GiB free so apt/docker still have headroom
  NEED_KB=$(( (__BOUNDARY_SWAP_SIZE_MB__ + 1024) * 1024 ))
  if [ -z "$AVAIL_KB" ] || [ "$AVAIL_KB" -lt "$NEED_KB" ]; then
    echo "⚠️  Insufficient free disk for __BOUNDARY_SWAP_SIZE__ swap (need ~$((__BOUNDARY_SWAP_SIZE_MB__ + 1024))MiB free) — skipping"
  else
    echo "=== Adding __BOUNDARY_SWAP_SIZE__ swap ==="
    fallocate -l __BOUNDARY_SWAP_SIZE__ /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=__BOUNDARY_SWAP_SIZE_MB__ status=none
    chmod 600 /swapfile
    mkswap /swapfile
    swapon /swapfile
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
    echo "✅ Swap enabled (__BOUNDARY_SWAP_SIZE__)"
  fi
fi

# Prefer keeping the working set in RAM (better for Docker/build hosts than default 60)
if [ -d /etc/sysctl.d ]; then
  echo 'vm.swappiness=10' > /etc/sysctl.d/99-boundary-swap.conf
  sysctl -p /etc/sysctl.d/99-boundary-swap.conf >/dev/null 2>&1 || sysctl vm.swappiness=10 >/dev/null 2>&1 || true
fi
