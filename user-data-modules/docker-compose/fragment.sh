# Install Docker Compose
echo "Installing Docker Compose..."

DOCKER_COMPOSE_INSTALLED=false

# Method 1: Try the official GitHub release (with fallback versions)
for version in "v2.28.1" "v2.24.5" "v2.23.3" "v2.22.0"; do
    echo "Trying Docker Compose version $version..."
    if sudo curl -SL "https://github.com/docker/compose/releases/download/${version}/docker-compose-linux-x86_64" -o /usr/local/bin/docker-compose --fail --silent --show-error; then
        if file /usr/local/bin/docker-compose | grep -q "ELF"; then
            echo "✅ Successfully downloaded Docker Compose $version"
            DOCKER_COMPOSE_INSTALLED=true
            break
        else
            echo "❌ Downloaded file is not a valid binary, trying next version..."
            sudo rm -f /usr/local/bin/docker-compose
        fi
    else
        echo "❌ Failed to download version $version, trying next version..."
    fi
done

# Method 2: Try using pip if curl method failed
if [ "$DOCKER_COMPOSE_INSTALLED" = false ]; then
    echo "Trying pip installation method..."
    if command -v pip3 >/dev/null 2>&1; then
        if sudo pip3 install docker-compose; then
            echo "✅ Successfully installed Docker Compose via pip"
            DOCKER_COMPOSE_INSTALLED=true
        fi
    elif command -v pip >/dev/null 2>&1; then
        if sudo pip install docker-compose; then
            echo "✅ Successfully installed Docker Compose via pip"
            DOCKER_COMPOSE_INSTALLED=true
        fi
    fi
fi

# Method 3: Try using apt if other methods failed
if [ "$DOCKER_COMPOSE_INSTALLED" = false ]; then
    echo "Trying apt installation method..."
    if sudo apt-get update && sudo apt-get install -y docker-compose-plugin; then
        echo "✅ Successfully installed Docker Compose via apt"
        DOCKER_COMPOSE_INSTALLED=true
        sudo ln -sf /usr/libexec/docker/cli-plugins/docker-compose /usr/local/bin/docker-compose
    fi
fi

# Verify installation
if [ "$DOCKER_COMPOSE_INSTALLED" = true ]; then
    sudo chmod +x /usr/local/bin/docker-compose
    sudo ln -sf /usr/local/bin/docker-compose /usr/bin/docker-compose

    if docker-compose --version >/dev/null 2>&1; then
        echo "✅ Docker Compose installation verified"
        docker-compose --version
    else
        echo "❌ Docker Compose installation verification failed"
        exit 1
    fi
else
    echo "❌ Failed to install Docker Compose using all methods"
    echo "Available Docker Compose alternatives:"
    echo "1. Manual installation: https://docs.docker.com/compose/install/"
    echo '2. Using Docker plugin: docker compose (note: no hyphen)'
    exit 1
fi
