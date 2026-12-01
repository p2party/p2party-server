#cloud-config
# =============================================================================
# P2Party Coturn STUN Server
# =============================================================================
# Public-facing server for STUN address discovery.
# Coturn is installed and configured, but TLS certs are managed by Ansible.
# =============================================================================
users:
  - name: ${ansible_user}
    groups: users, admin
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    ssh_authorized_keys:
      ${ssh_keys}

packages:
  - fail2ban
  - ufw
  - coturn
  - certbot
  - net-tools

package_update: true
package_upgrade: true

write_files:
  # The host supports STUN binding from its first boot.
  - path: /etc/turnserver.conf
    permissions: '0640'
    owner: root:turnserver
    content: |
      stun-only
      listening-port=3478
      no-cli
      no-stdout-log
      log-file=/dev/null

  - path: /root/setup-coturn.sh
    permissions: '0755'
    content: |
      #!/bin/bash
      set -euo pipefail

      # Enable the daemon in /etc/default/coturn, but do NOT enable the unit.
      # cloud-init ends in a reboot, so `systemctl enable` here would start
      # coturn on the stock config before Ansible ever runs. setup-coturn.yml
      # enables and starts the service after writing the real configuration.
      sed -i 's/#TURNSERVER_ENABLED=1/TURNSERVER_ENABLED=1/' /etc/default/coturn

      systemctl disable --now coturn || true

      echo "Coturn installed and held down - run playbooks/setup-coturn.yml to configure"

runcmd:
  - printf "[sshd]\nenabled = true\nbanaction = iptables-multiport" > /etc/fail2ban/jail.local
  - systemctl enable fail2ban
  - ufw default deny incoming
  - ufw default allow outgoing
  - ufw allow from 10.231.0.0/24 to any port ${ssh_port} proto tcp comment 'SSH from private net'
  - ufw allow 80/tcp comment 'HTTP ACME'
  - ufw allow 443/tcp comment 'STUN TLS'
  - ufw allow 443/udp comment 'STUN DTLS'
  - ufw allow 3478/tcp comment 'STUN TCP'
  - ufw allow 3478/udp comment 'STUN UDP'
  - ufw --force enable
  - sed -i -e "/^#*Port /c\Port ${ssh_port}" /etc/ssh/sshd_config
  - sed -i -e '/^\(#\|\)PermitRootLogin/s/^.*$/PermitRootLogin no/' /etc/ssh/sshd_config
  - sed -i -e '/^\(#\|\)PasswordAuthentication/s/^.*$/PasswordAuthentication no/' /etc/ssh/sshd_config
  - sed -i -e '/^\(#\|\)PubkeyAuthentication/s/^.*$/PubkeyAuthentication yes/' /etc/ssh/sshd_config
  - sed -i -e '/^\(#\|\)AuthenticationMethods/s/^.*$/AuthenticationMethods publickey/' /etc/ssh/sshd_config
  - sed -i -e '/^\(#\|\)PermitEmptyPasswords/s/^.*$/PermitEmptyPasswords no/' /etc/ssh/sshd_config
  - sed -i -e '/^\(#\|\)KbdInteractiveAuthentication/s/^.*$/KbdInteractiveAuthentication no/' /etc/ssh/sshd_config
  - sed -i -e '/^\(#\|\)ChallengeResponseAuthentication/s/^.*$/ChallengeResponseAuthentication no/' /etc/ssh/sshd_config
  - sed -i -e '/^\(#\|\)MaxAuthTries/s/^.*$/MaxAuthTries 3/' /etc/ssh/sshd_config
  - sed -i -e '/^\(#\|\)AllowTcpForwarding/s/^.*$/AllowTcpForwarding no/' /etc/ssh/sshd_config
  - sed -i -e '/^\(#\|\)X11Forwarding/s/^.*$/X11Forwarding no/' /etc/ssh/sshd_config
  - sed -i -e '/^\(#\|\)AllowAgentForwarding/s/^.*$/AllowAgentForwarding no/' /etc/ssh/sshd_config
  - sed -i -e '/^\(#\|\)AuthorizedKeysFile/s/^.*$/AuthorizedKeysFile .ssh\/authorized_keys/' /etc/ssh/sshd_config
  - sed -i '$ a AllowUsers ${ansible_user}' /etc/ssh/sshd_config
  - /root/setup-coturn.sh
  - echo "Cloud-init complete" > /root/.provisioning_complete
  - reboot

final_message: "P2Party Coturn ready"
