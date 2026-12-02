import { describe, expect, it } from 'vitest';
import { identifyServers } from '../../../src/failover.js';

describe('identifyServers', () => {
  it('identifies servers from ha.primary/standby config', () => {
    const envConfig = {
      ha: {
        enabled: true,
        primary: { masterIp: '1.2.3.4', floatingIp: '10.0.0.1', region: 'fsn1' },
        standby: { masterIp: '5.6.7.8', floatingIp: '10.0.0.2', region: 'nbg1' },
      },
    };

    const result = identifyServers('prod', envConfig, { environments: {} });
    expect(result).toEqual({
      primary: { ip: '1.2.3.4', floatingIp: '10.0.0.1', region: 'fsn1', envKey: 'prod' },
      standby: { ip: '5.6.7.8', floatingIp: '10.0.0.2', region: 'nbg1', envKey: 'prod' },
    });
  });

  it('falls back to masterIp when floatingIp is not in config', () => {
    const envConfig = {
      ha: {
        enabled: true,
        primary: { masterIp: '1.2.3.4', region: 'fsn1' },
        standby: { masterIp: '5.6.7.8', region: 'nbg1' },
      },
    };

    const result = identifyServers('prod', envConfig, { environments: {} });
    expect(result).toEqual({
      primary: { ip: '1.2.3.4', floatingIp: '1.2.3.4', region: 'fsn1', envKey: 'prod' },
      standby: { ip: '5.6.7.8', floatingIp: '5.6.7.8', region: 'nbg1', envKey: 'prod' },
    });
  });

  it('compose-ha: each side is the servers[] entry of the stack its role names', () => {
    const envConfig = {
      deployMode: 'compose-ha',
      ha: { enabled: true, primary: { stack: 'prod-primary' }, standby: { stack: 'prod-standby' } },
      servers: [
        { ip: '5.6.7.8', name: 'app-prod-standby', stack: 'prod-standby', region: 'nbg1' },
        { ip: '1.2.3.4', name: 'app-prod-primary', stack: 'prod-primary', region: 'fsn1' },
      ],
      region: 'fsn1',
      secondaryRegion: 'nbg1',
    };

    const result = identifyServers('prod', envConfig, { environments: {} });
    // A compose node has no cluster ingress, so no floating IP.
    expect(result).toEqual({
      primary: { ip: '1.2.3.4', floatingIp: null, region: 'fsn1', envKey: 'prod' },
      standby: { ip: '5.6.7.8', floatingIp: null, region: 'nbg1', envKey: 'prod' },
    });
  });

  it('after a failover the promoted node is the primary, its own region with it', () => {
    const envConfig = {
      deployMode: 'compose-ha',
      ha: { enabled: true, primary: { stack: 'prod-standby' }, standby: { stack: 'prod-primary' } },
      servers: [
        { ip: '1.2.3.4', name: 'app-prod-primary', stack: 'prod-primary', region: 'fsn1' },
        { ip: '5.6.7.8', name: 'app-prod-standby', stack: 'prod-standby', region: 'nbg1' },
      ],
    };
    const result = identifyServers('prod', envConfig, { environments: {} });
    expect(result?.primary).toMatchObject({ ip: '5.6.7.8', region: 'nbg1' });
    expect(result?.standby).toMatchObject({ ip: '1.2.3.4', region: 'fsn1' });
  });

  it('never guesses from order or names: a servers array with no roles on record is no pair', () => {
    const envConfig = {
      servers: [
        { ip: '1.2.3.4', name: 'server-a' },
        { ip: '5.6.7.8', name: 'server-b' },
      ],
      region: 'fsn1',
      secondaryRegion: 'nbg1',
    };
    expect(identifyServers('prod', envConfig, { environments: {} })).toBeNull();
  });

  it('refuses a pair whose roles both name one stack', () => {
    const envConfig = {
      ha: { enabled: true, primary: { stack: 'prod-primary' }, standby: { stack: 'prod-primary' } },
      servers: [{ ip: '1.2.3.4', name: 'a', stack: 'prod-primary' }],
    };
    expect(() => identifyServers('prod', envConfig, { environments: {} })).toThrow(
      /both name stack prod-primary/,
    );
  });

  it('returns null when no HA config and insufficient servers', () => {
    expect(identifyServers('prod', {}, { environments: {} })).toBeNull();
    expect(
      identifyServers('prod', { servers: [{ ip: '1.2.3.4' }] }, { environments: {} }),
    ).toBeNull();
  });

  it('returns null when a side names a stack with no server on record', () => {
    const envConfig = {
      ha: { enabled: true, primary: { stack: 'prod-primary' }, standby: { stack: 'prod-standby' } },
      servers: [{ ip: '1.2.3.4', name: 'a', stack: 'prod-primary' }],
    };
    expect(identifyServers('prod', envConfig, { environments: {} })).toBeNull();
  });

  it('prefers ha.primary/standby over servers array', () => {
    const envConfig = {
      ha: {
        enabled: true,
        primary: { masterIp: '10.0.0.1', floatingIp: '10.0.1.1', region: 'fsn1' },
        standby: { masterIp: '10.0.0.2', floatingIp: '10.0.1.2', region: 'nbg1' },
      },
      servers: [
        { ip: '1.2.3.4', name: 'wrong' },
        { ip: '5.6.7.8', name: 'wrong' },
      ],
      region: 'fsn1',
      secondaryRegion: 'nbg1',
    };

    const result = identifyServers('prod', envConfig, { environments: {} });
    expect(result?.primary.ip).toBe('10.0.0.1');
    expect(result?.primary.floatingIp).toBe('10.0.1.1');
    expect(result?.standby.ip).toBe('10.0.0.2');
    expect(result?.standby.floatingIp).toBe('10.0.1.2');
  });
});
