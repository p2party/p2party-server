# ============================================================================
# P2Party Coturn STUN Server
# ============================================================================
# Public IP required for STUN address discovery.
# DNS: turn.p2party.com + stun.p2party.com → this server
# Ports: 3478 (STUN), 443 (TLS/DTLS)
# ============================================================================

resource "hcloud_server" "p2party_coturn" {
  count = var.deploy_coturn ? 1 : 0

  name        = "p2party-coturn"
  image       = "ubuntu-24.04"
  server_type = "cpx22" # 3 vCPU, 4GB RAM (shared arm64)
  location    = "nbg1"  # Nuremberg, Germany

  delete_protection  = false
  rebuild_protection = false

  public_net {
    ipv4_enabled = true
    ipv6_enabled = true
  }

  network {
    network_id = hcloud_network.p2party.id
    ip         = var.p2party_coturn_ip
  }

  ssh_keys = [
    hcloud_ssh_key.operator_key_1.id,
    hcloud_ssh_key.operator_key_2.id,
    hcloud_ssh_key.operator_key_3.id,
  ]

  labels = {
    project     = "p2party"
    role        = "turn"
    environment = "production"
  }

  user_data = templatefile("${path.module}/templates/coturn_cloud_init.yaml.tpl", {
    ssh_port     = var.p2party_coturn_ssh_port
    ansible_user = var.p2party_ansible_user
    ssh_keys     = "- ${join("\n      - ", [for k in local.ssh_public_keys : trimspace(k)])}"
  })


  # user_data is ForceNew in the hcloud provider, and cloud-init only ever runs
  # on first boot — so an edit to the template cannot reach this server anyway,
  # it can only destroy and recreate it. Matches hcloud_server.p2party_signaling.
  lifecycle {
    ignore_changes = [user_data]
  }
  depends_on = [
    hcloud_network_subnet.p2party,
  ]
}

# ============================================================================
# Firewall
# ============================================================================

resource "hcloud_firewall" "p2party_coturn" {
  name = "p2party-coturn-firewall"

  # SSH from private network
  rule {
    direction  = "in"
    protocol   = "tcp"
    port       = var.p2party_coturn_ssh_port
    source_ips = [var.p2party_subnet]
  }

  # STUN TLS (TCP)
  rule {
    direction  = "in"
    protocol   = "tcp"
    port       = "443"
    source_ips = ["0.0.0.0/0", "::/0"]
  }

  # STUN (UDP on 443)
  rule {
    direction  = "in"
    protocol   = "udp"
    port       = "443"
    source_ips = ["0.0.0.0/0", "::/0"]
  }

  # STUN classic port (UDP 3478)
  rule {
    direction  = "in"
    protocol   = "udp"
    port       = "3478"
    source_ips = ["0.0.0.0/0", "::/0"]
  }

  # STUN classic port (TCP 3478)
  rule {
    direction  = "in"
    protocol   = "tcp"
    port       = "3478"
    source_ips = ["0.0.0.0/0", "::/0"]
  }

  # HTTP for ACME/Let's Encrypt certificate challenges
  rule {
    direction  = "in"
    protocol   = "tcp"
    port       = "80"
    source_ips = ["0.0.0.0/0", "::/0"]
  }

  # Peer ICE ports are assigned by browsers and their NATs. Hetzner filters
  # the destination port. The host checks both the source range and service UID.
  dynamic "rule" {
    for_each = var.hosted_relay_udp[*]
    content {
      direction  = "in"
      protocol   = "udp"
      port       = "${rule.value.min}-${rule.value.max}"
      source_ips = ["0.0.0.0/0", "::/0"]
    }
  }
  dynamic "rule" {
    for_each = var.hosted_relay_udp[*]
    content {
      direction       = "out"
      protocol        = "udp"
      port            = "1024-65535"
      destination_ips = ["0.0.0.0/0", "::/0"]
    }
  }

  dynamic "rule" {
    for_each = local.p2party_baseline_egress
    content {
      direction       = "out"
      protocol        = rule.value.protocol
      port            = rule.value.port
      destination_ips = rule.value.destination_ips
    }
  }
}

resource "hcloud_firewall_attachment" "p2party_coturn" {
  count       = var.deploy_coturn ? 1 : 0
  firewall_id = hcloud_firewall.p2party_coturn.id
  server_ids  = [hcloud_server.p2party_coturn[0].id]
}

# ============================================================================
# Outputs
# ============================================================================

output "p2party_coturn_public_ipv4" {
  description = "Coturn server public IPv4"
  value       = var.deploy_coturn ? hcloud_server.p2party_coturn[0].ipv4_address : null
}

output "p2party_coturn_public_ipv6" {
  description = "Coturn server public IPv6"
  value       = var.deploy_coturn ? hcloud_server.p2party_coturn[0].ipv6_address : null
}
