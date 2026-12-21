/**
 * The web address of the project that a checkout's `origin` belongs to, for the Windows setup.
 * Returns '' for anything that is not an address other people can open (a folder, an SSH alias),
 * and never a user name or a token that the remote carries: the setup is given to others.
 */
export function projectUrl(remote) {
  const text = remote.trim();
  // git@host:group/project.git. A host without a dot is an alias of this computer.
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+\.[^:/\s]+):(?!\/)(\S+)$/.exec(text);
  let url;
  try {
    url = new URL(scp ? `https://${scp[1]}/${scp[2]}` : text);
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'ssh:') return '';
  const host = url.protocol === 'ssh:' ? url.hostname : url.host;
  const project = url.pathname.replace(/\/+$/, '').replace(/\.git$/, '');
  return host.includes('.') && project !== '' ? `https://${host}${project}` : '';
}
