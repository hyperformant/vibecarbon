/**
 * lib/iac/index.js names no provider in its code: what one provider's Pulumi
 * provider needs around a refresh or an up is a hook on its class
 * (STATE_GONE_PROBES, repairRefreshedState, upFailureExplainer in
 * providers/base.js), and index.js only calls the hook. Comments may name a
 * provider as an example; code, and a string that is a provider id, may not.
 */
import { describe, expect, it } from 'vitest';
import { VULTR_GONE_PROBES } from '../../../src/lib/iac/vultr-gone-resources.js';
import { BaseProvider, PROVIDERS } from '../../../src/lib/providers/index.js';
import { readRepoFile } from '../../_shared/source-files.js';
import { CODE, COMMENT, lex, STRING } from '../helpers/js-call-scan.js';

const INDEX = 'src/lib/iac/index.js';

/** The text of each run of `kind` in `text`, as the lexer classifies it. */
function runs(text: string, mask: Uint8Array, kind: number) {
  const out: string[] = [];
  let start = -1;
  for (let i = 0; i <= text.length; i++) {
    const inRun = i < text.length && mask[i] === kind;
    if (inRun && start === -1) start = i;
    if (!inRun && start !== -1) {
      out.push(text.slice(start, i));
      start = -1;
    }
  }
  return out;
}

const ids = Object.keys(PROVIDERS);
/** A provider's id or its Pulumi resources' words (droplet, firewallRule, ...). */
const NAMED = new RegExp(`\\b\\w*(${[...ids, 'droplet'].join('|')})\\w*\\b`, 'gi');

describe(`${INDEX} names no provider in code`, () => {
  const text = readRepoFile(INDEX);
  const { mask, errors } = lex(text);

  it('lexes cleanly, and the comments do name providers (the check is about code)', () => {
    expect(errors).toEqual([]);
    expect(runs(text, mask, COMMENT).join('\n')).toMatch(/Vultr/);
  });

  it('no identifier in its code names a provider', () => {
    expect(runs(text, mask, CODE).join('\n').match(NAMED) ?? []).toEqual([]);
  });

  it('no string in its code is a provider id', () => {
    const quoted = new Set(ids.flatMap((id) => [`'${id}'`, `"${id}"`, `\`${id}\``]));
    // The STRING runs keep their delimiters, so a literal that is only an id
    // is its quoted form.
    expect(runs(text, mask, STRING).filter((s) => quoted.has(s))).toEqual([]);
  });

  it('bites: the branch this replaced is found', () => {
    const old =
      "if (options?.provider !== 'vultr' || !token) return;\nconst p = createDropletPlanRecorder();\n";
    const { mask: m } = lex(old);
    expect(runs(old, m, CODE).join('\n').match(NAMED)).toEqual(['createDropletPlanRecorder']);
    expect(runs(old, m, STRING)).toContain("'vultr'");
  });
});

describe('the provider hooks default to none', () => {
  it('the base class has none, and Vultr probes its own table', () => {
    const Base = BaseProvider as unknown as Record<string, unknown>;
    for (const hook of ['STATE_GONE_PROBES', 'repairRefreshedState', 'upFailureExplainer']) {
      expect(Base[hook], hook).toBeNull();
    }
    expect(PROVIDERS.vultr.STATE_GONE_PROBES).toBe(VULTR_GONE_PROBES);
  });

  it('the DigitalOcean explainer words the out-of-stock refusal from the up events', () => {
    const explainer = (
      PROVIDERS.digitalocean as unknown as {
        upFailureExplainer: () => {
          onEvent: (e: unknown) => void;
          explain: (e: unknown) => Error | null;
        };
      }
    ).upFailureExplainer();
    explainer.onEvent({
      resourcePreEvent: {
        metadata: {
          urn: 'urn:pulumi:e::p::digitalocean:index/droplet:Droplet::db',
          type: 'digitalocean:index/droplet:Droplet',
          new: { inputs: { size: 's-2vcpu-4gb', region: 'nyc3' } },
        },
      },
    });
    const refused = new Error(
      'digitalocean:index:Droplet (db):\n  error: Error creating droplet: POST https://api.digitalocean.com/v2/droplets: 422 (request "x") Size is not available in this region.',
    );
    expect(explainer.explain(refused)?.message).toContain('"s-2vcpu-4gb" in nyc3');
    expect(explainer.explain(new Error('unrelated'))).toBeNull();
  });
});
