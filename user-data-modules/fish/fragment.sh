# Install fish shell and make it the default shell
echo "Installing fish shell..."
sudo apt-get install -y fish

# Add fish to /etc/shells if not already present
if ! grep -q "/usr/bin/fish" /etc/shells; then
    echo "/usr/bin/fish" | sudo tee -a /etc/shells
fi

# Make fish the default shell for the sudo user (after user exists). root keeps
# its POSIX shell so tools that connect as root aren't affected.
if command -v fish >/dev/null 2>&1; then
    sudo chsh -s /usr/bin/fish ${sudo_username}
    echo "✅ Fish shell set as default for ${sudo_username}"
else
    echo "⚠️  Fish shell installation failed"
fi

# Create fish configuration directory and config for the sudo user
sudo -u ${sudo_username} mkdir -p /home/${sudo_username}/.config/fish
sudo -u ${sudo_username} tee /home/${sudo_username}/.config/fish/config.fish > /dev/null << 'EOF'
# Fish shell configuration for ${sudo_username}

# Set PATH to include common directories
set -gx PATH $PATH /usr/local/bin /usr/local/sbin

# Set some useful aliases
alias ll='ls -la'
alias la='ls -A'
alias l='ls -CF'
alias ..='cd ..'
alias ...='cd ../..'

# Docker aliases
alias dps='docker ps'
alias dpa='docker ps -a'
alias di='docker images'
alias dex='docker exec -it'

# Git aliases
alias gs='git status'
alias ga='git add'
alias gc='git commit'
alias gp='git push'
alias gl='git log --oneline'

# System aliases
alias update='sudo apt update && sudo apt upgrade -y'
alias install='sudo apt install'
alias remove='sudo apt remove'

# Function to show system info
function sysinfo
    echo "=== System Information ==="
    echo "Hostname: "(hostname)
    echo "OS: "(lsb_release -d | cut -f2)
    echo "Kernel: "(uname -r)
    echo "Uptime: "(uptime -p)
    echo "Memory: "(free -h | awk 'NR==2{printf "%s/%s", $3,$2}')
    echo "Disk: "(df -h / | awk 'NR==2{printf "%s/%s", $3,$2}')
    echo "Load: "(uptime | awk -F'load average:' '{print $2}')
end

# Function to show deployment info
function deployment-info
    echo "=== Deployment Information ==="
    if test -f /var/log/deployment-complete.marker
        cat /var/log/deployment-complete.marker
    else
        echo "Deployment marker not found"
    end

    if test -f /etc/boundary/volume_path
        echo "Volume path: "(cat /etc/boundary/volume_path)
    end

    if test -f /var/log/ssh-setup.log
        echo "SSH setup log: /var/log/ssh-setup.log"
    end
end

# Welcome message, replacing fish's default greeting. Interactive shells only:
# fish reads this file for every session, including ssh commands and scp/sftp,
# where any output corrupts the transfer.
if status is-interactive
    set -g fish_greeting
    echo "Welcome to fish shell on "(hostname)"!"
    echo "Type 'sysinfo' for system information"
    echo "Type 'deployment-info' for deployment details"
    echo "Type 'help' for fish shell help"
end
EOF

echo "✅ Fish shell installed and configured"
