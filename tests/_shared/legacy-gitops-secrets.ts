/**
 * The cloud Secret step the GitOps layer's deploy.yml carried before the CLI
 * took over handing the provider API token to the cluster, verbatim as of
 * 9c32d9ce: tests/unit/deploy/gitops-provider-token.test.ts puts it back into
 * a deploy.yml. A record of the past: never edit it.
 */

export const LEGACY_GITOPS_STEP = [
  '      - name: Apply kube-system/hcloud Secret (CCM + CSI)',
  '        env:',
  `          HETZNER_API_TOKEN: \${{ secrets.HETZNER_API_TOKEN }}`,
  `          HCLOUD_NETWORK_ID: \${{ vars.HCLOUD_NETWORK_ID }}`,
  '        run: |',
  '          kubectl create secret generic hcloud \\',
  '            --namespace=kube-system \\',
  '            --from-literal=token="$HETZNER_API_TOKEN" \\',
  '            --from-literal=network="$HCLOUD_NETWORK_ID" \\',
  '            --dry-run=client -o yaml \\',
  '          | kubectl apply --server-side --force-conflicts \\',
  '              --field-manager=github-actions-deploy -f -',
].join('\n');
