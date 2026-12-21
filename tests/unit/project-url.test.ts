import { describe, expect, it } from 'vitest';

import { projectUrl } from '../../scripts/projectUrl.mjs';

describe('the project address in the Windows setup (scripts/projectUrl.mjs)', () => {
  it.each([
    ['https://code.example.com/team/app.git\n', 'https://code.example.com/team/app'],
    ['https://code.example.com:8443/team/app/', 'https://code.example.com:8443/team/app'],
    ['git@code.example.com:team/app.git', 'https://code.example.com/team/app'],
    ['ssh://git@code.example.com:2222/team/app.git', 'https://code.example.com/team/app'],
  ])('turns the remote %j into an address', (remote, address) => {
    expect(projectUrl(remote)).toBe(address);
  });

  it('leaves out a user name and a token', () => {
    expect(projectUrl('https://user:not-a-real-token@code.example.com/team/app.git')).toBe(
      'https://code.example.com/team/app',
    );
  });

  it.each([
    '',
    'D:\\projects\\app',
    '../app.git',
    'file:///srv/app.git',
    'my-alias:team/app.git',
    'https://code.example.com/',
  ])('names no address for %j', (remote) => {
    expect(projectUrl(remote)).toBe('');
  });
});
