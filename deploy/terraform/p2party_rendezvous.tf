# The Hazel pilot has one operator. Each name identifies a different store
# and also exposes the existing operator's ledger RPC through Caddy.
resource "cloudflare_dns_record" "rendezvous" {
  for_each = var.deploy_signaling ? toset(["validator-1", "validator-2"]) : toset([])

  zone_id = var.cloudflare_zone_id_p2party
  name    = "${each.key}.p2party.com"
  type    = "CNAME"
  content = local.signaling_dns_name
  proxied = false
  ttl     = 300
}
