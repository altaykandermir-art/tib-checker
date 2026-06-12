// Google AMP Cache URL derivation. casilotuyelik.xyz ->
// https://casilotuyelik-xyz.cdn.ampproject.org/c/s/casilotuyelik.xyz/amp
function cacheSubdomain(domain) {
  return String(domain).toLowerCase().replace(/\.$/, '')
    .replace(/-/g, '--')
    .replace(/\./g, '-');
}

function ampCacheUrl(domain, path = '/amp') {
  domain = String(domain).toLowerCase().replace(/\.$/, '');
  if (!path.startsWith('/')) path = '/' + path;
  return `https://${cacheSubdomain(domain)}.cdn.ampproject.org/c/s/${domain}${path}`;
}

module.exports = { cacheSubdomain, ampCacheUrl };
