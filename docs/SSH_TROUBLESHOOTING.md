# SSH Troubleshooting Guide

## Overview

This guide helps diagnose and resolve SSH connection issues with your Boundary Ecosystem deployments.

## Common SSH Issues

### 1. Permission Denied (publickey)

**Symptoms:**
```
Permission denied (publickey).
```

**Causes:**
- SSH key not properly configured
- Wrong username
- SSH service not running
- Firewall blocking SSH

**Solutions:**

#### Check SSH Key Configuration
```bash
# On your local machine, verify your SSH key
ssh-add -l

# If no keys loaded, add your key
ssh-add ~/.ssh/id_rsa

# Test SSH connection with verbose output
ssh -v username@server_ip
```

#### Verify Server SSH Configuration
```bash
# Connect to server via console/cloud provider interface
# Check if SSH service is running
sudo systemctl status ssh

# Check SSH configuration
sudo sshd -t

# View SSH logs
sudo journalctl -u ssh -f

# Check authorized_keys file
sudo cat /home/username/.ssh/authorized_keys
```

#### Check File Permissions
```bash
# SSH directory permissions should be 700
ls -la /home/username/.ssh/

# authorized_keys should be 600
ls -la /home/username/.ssh/authorized_keys

# Fix permissions if needed
sudo chmod 700 /home/username/.ssh
sudo chmod 600 /home/username/.ssh/authorized_keys
sudo chown -R username:username /home/username/.ssh
```

### 2. Connection Refused

**Symptoms:**
```
ssh: connect to host server_ip port 22: Connection refused
```

**Causes:**
- SSH service not running
- Firewall blocking port 22
- Wrong port number

**Solutions:**

#### Check SSH Service
```bash
# Check if SSH service is running
sudo systemctl status ssh

# Start SSH service if not running
sudo systemctl start ssh
sudo systemctl enable ssh

# Check if SSH is listening on port 22
sudo netstat -tlnp | grep :22
```

#### Check Firewall
```bash
# Check UFW status
sudo ufw status

# Allow SSH if not already allowed
sudo ufw allow ssh
sudo ufw allow 22

# Check iptables
sudo iptables -L | grep 22
```

### 3. Host Key Verification Failed

**Symptoms:**
```
WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!
```

**Causes:**
- Server was reinstalled
- IP address reassigned to different server
- Man-in-the-middle attack (rare)

**Solutions:**

#### Remove Old Host Key
```bash
# Remove the old host key from known_hosts
ssh-keygen -R server_ip

# Or manually edit known_hosts
nano ~/.ssh/known_hosts
```

### 4. SSH Key Generation Issues

**Symptoms:**
- No SSH keys found during deployment
- Generated keys not working

**Solutions:**

#### Manual SSH Key Generation
```bash
# Generate new SSH key pair
ssh-keygen -t rsa -b 4096 -f ~/.ssh/id_rsa -N ""

# Copy public key to server
ssh-copy-id username@server_ip

# Or manually copy the key
cat ~/.ssh/id_rsa.pub | ssh username@server_ip "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"
```

## Debugging Steps

### 1. Enable Verbose SSH Logging

```bash
# Connect with verbose output
ssh -v username@server_ip

# More verbose output
ssh -vv username@server_ip

# Maximum verbosity
ssh -vvv username@server_ip
```

### 2. Check Server Logs

```bash
# SSH service logs
sudo journalctl -u ssh -f

# System logs
sudo tail -f /var/log/auth.log

# SSH setup log (created by user_data script)
sudo cat /var/log/ssh-setup.log
```

### 3. Test SSH Configuration

```bash
# Test SSH configuration syntax
sudo sshd -t

# Test SSH configuration with specific config file
sudo sshd -t -f /etc/ssh/sshd_config

# Check SSH service status
sudo systemctl status ssh
```

## Provider-Specific Issues

### DigitalOcean

**Common Issues:**
- SSH key not added to account
- Wrong droplet user (usually `root`)

**Solutions:**
```bash
# Add SSH key to DigitalOcean account via web interface
# Or use doctl CLI
doctl compute ssh-key import my-key --public-key-file ~/.ssh/id_rsa.pub

# Connect as root initially
ssh root@droplet_ip
```

### Vultr

**Common Issues:**
- SSH key not configured in Vultr account
- Instance not fully booted

**Solutions:**
```bash
# Add SSH key via Vultr web interface
# Wait for instance to fully boot (check console)

# Connect with specific key
ssh -i ~/.ssh/id_rsa root@instance_ip
```

### OCI

**Common Issues:**
- SSH key not in correct format
- Wrong username (usually `ubuntu` or `opc`)

**Solutions:**
```bash
# Check instance metadata for SSH key
# Ensure key is in OpenSSH format

# Try different usernames
ssh ubuntu@instance_ip
ssh opc@instance_ip
```

## Emergency Access

### Cloud Provider Console

If SSH is completely broken, use the cloud provider's console access:

1. **DigitalOcean:** Console access via web interface
2. **Vultr:** Console access via web interface  
3. **OCI:** Console access via web interface
4. **AWS:** EC2 Instance Connect or Systems Manager Session Manager

### Reset SSH Configuration

```bash
# Backup current SSH config
sudo cp /etc/ssh/sshd_config /etc/ssh/sshd_config.broken

# Or create minimal SSH config
sudo tee /etc/ssh/sshd_config << 'EOF'
Port 22
Protocol 2
HostKey /etc/ssh/ssh_host_rsa_key
HostKey /etc/ssh/ssh_host_ecdsa_key
HostKey /etc/ssh/ssh_host_ed25519_key
UsePrivilegeSeparation yes
KeyRegenerationInterval 3600
ServerKeyBits 1024
SyslogFacility AUTH
LogLevel INFO
LoginGraceTime 120
PermitRootLogin prohibit-password
StrictModes yes
RSAAuthentication yes
PubkeyAuthentication yes
AuthorizedKeysFile %h/.ssh/authorized_keys
IgnoreRhosts yes
RhostsRSAAuthentication no
HostbasedAuthentication no
PermitEmptyPasswords no
ChallengeResponseAuthentication no
PasswordAuthentication no
X11Forwarding yes
X11DisplayOffset 10
PrintMotd no
PrintLastLog yes
TCPKeepAlive yes
AcceptEnv LANG LC_*
Subsystem sftp /usr/lib/openssh/sftp-server
UsePAM yes
EOF

# Restart SSH service
sudo systemctl restart ssh
```

## Prevention

### 1. Use SSH Key Management

```bash
# Use ssh-agent for key management
eval $(ssh-agent)
ssh-add ~/.ssh/id_rsa

# Use SSH config for easier connections
cat >> ~/.ssh/config << 'EOF'
Host myserver
    HostName server_ip
    User username
    IdentityFile ~/.ssh/id_rsa
    IdentitiesOnly yes
EOF
```

### 2. Regular SSH Health Checks

```bash
# Test SSH connection
ssh -o ConnectTimeout=10 username@server_ip "echo 'SSH connection successful'"

# Check SSH service status
ssh username@server_ip "sudo systemctl status ssh"
```

### 3. Backup SSH Configuration

```bash
# Backup SSH config before changes
sudo cp /etc/ssh/sshd_config /etc/ssh/sshd_config.$(date +%Y%m%d_%H%M%S)

# Backup authorized_keys
cp ~/.ssh/authorized_keys ~/.ssh/authorized_keys.$(date +%Y%m%d_%H%M%S)
```

## Getting Help

If you're still having SSH issues:

1. **Check the logs:** Use the debugging steps above
2. **Review deployment logs:** Check `/var/log/cloud-init-output.log`
3. **Verify infrastructure config:** Ensure SSH key is properly configured
4. **Test with different client:** Try connecting from a different machine
5. **Contact support:** Use cloud provider support if console access is available

## Quick Reference

### Common Commands
```bash
# Test SSH connection
ssh -o ConnectTimeout=10 username@server_ip

# Check SSH service
sudo systemctl status ssh

# View SSH logs
sudo journalctl -u ssh -f

# Check SSH configuration
sudo sshd -t

# Fix permissions
sudo chmod 700 ~/.ssh
sudo chmod 600 ~/.ssh/authorized_keys
```

### File Locations
- SSH config: `/etc/ssh/sshd_config`
- SSH logs: `/var/log/auth.log`
- User SSH dir: `/home/username/.ssh/`
- Authorized keys: `/home/username/.ssh/authorized_keys`
- SSH setup log: `/var/log/ssh-setup.log` 