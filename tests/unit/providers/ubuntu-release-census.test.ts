import { describe, expect, it } from 'vitest';
import { DigitalOceanProvider } from '../../../src/lib/providers/digitalocean.js';
import { HetznerProvider } from '../../../src/lib/providers/hetzner.js';
import { LinodeProvider } from '../../../src/lib/providers/linode.js';
import { ScalewayProvider } from '../../../src/lib/providers/scaleway.js';
import { VultrProvider } from '../../../src/lib/providers/vultr.js';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';

/**
 * All five providers boot the same Ubuntu release, or none do: the shell we run
 * on a server, its AppArmor profiles and its apt behaviour all follow the
 * release, so one provider left behind is a different product. Each provider
 * spells the release its own way, once, in its OS_IMAGE. The Pulumi programs
 * read that static, so the census names every spelling in one place and holds
 * the programs to never restating one.
 */
const FIVE = [
  ['hetzner', HetznerProvider, 'ubuntu-26.04'],
  ['digitalocean', DigitalOceanProvider, 'ubuntu-26-04-x64'],
  ['linode', LinodeProvider, 'linode/ubuntu26.04'],
  ['vultr', VultrProvider, '2760'],
  ['scaleway', ScalewayProvider, 'ubuntu_resolute'],
] as const;

const programs = sourceFiles(`${REPO_ROOT}/src/lib/iac/programs`, {
  exts: ['.js'],
  relativeTo: REPO_ROOT,
});

describe('every provider boots Ubuntu 26.04', () => {
  it.each(FIVE)('%s: OS_IMAGE is its 26.04 image, and its programs read it', (id, P, image) => {
    expect(P.OS_IMAGE).toBe(image);
    const own = programs.filter((file) => file.includes(`/programs/${id}-`));
    // Its compose program and its k8s program.
    expect(own).toHaveLength(2);
    for (const file of own) {
      const text = readRepoFile(file);
      expect(text, file).toContain(`${P.name}.OS_IMAGE`);
      expect(text, `${file} restates ${image}`).not.toMatch(new RegExp(`\\b${image}\\b`));
    }
  });
});
