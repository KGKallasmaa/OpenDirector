import { execFile } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

function newer(current, candidate) {
  if (![current, candidate].every((v) => typeof v === 'string' && v.length <= 64 && stable.test(v)))
    return false
  const installed = current.split('.')
  for (const [i, part] of candidate.split('.').entries()) {
    if (part !== installed[i]) return BigInt(part) > BigInt(installed[i])
  }
  return false
}

export function desktopOffer(snapshot) {
  if (
    snapshot.installation === 'desktop' &&
    snapshot.status === 'available' &&
    snapshot.badge === true &&
    snapshot.skipped !== snapshot.compatible &&
    newer(snapshot.current, snapshot.compatible)
  )
    return snapshot.compatible
}

export function installedVersion(root) {
  try {
    const entries = readdirSync(join(root, 'runtime/lib/python3.12/site-packages')).filter((name) =>
      /^opendirector-[^-]+\.dist-info$/.test(name),
    )
    if (entries.length === 1) return entries[0].slice('opendirector-'.length, -'.dist-info'.length)
  } catch {}
}

export function uvEnvironment(path, home, source = process.env) {
  const env = { PATH: path, HOME: home }
  for (const [key, value] of Object.entries(source)) {
    if (
      /^(https?_proxy|all_proxy|no_proxy|ssl_cert_file|ssl_cert_dir|requests_ca_bundle|curl_ca_bundle|uv_native_tls|uv_system_certs)$/i.test(
        key,
      )
    )
      env[key] = value
  }
  return env
}

export function resolveWheel(root, path) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'uv',
      [
        'pip',
        'compile',
        '-',
        '--no-header',
        '--no-annotate',
        '--no-deps',
        '--no-config',
        '--no-python-downloads',
        '--only-binary',
        ':all:',
        '--prerelease',
        'disallow',
        '--index-url',
        'https://pypi.org/simple',
        '--python',
        join(root, 'runtime/bin/python'),
      ],
      { cwd: root, env: uvEnvironment(path, process.env.HOME), timeout: 15000, maxBuffer: 65536 },
      (error, stdout) => {
        const version = /^opendirector==([^\s]+)$/.exec(stdout.trim())?.[1]
        if (error || !version || !stable.test(version)) reject(Error('unavailable'))
        else resolve(version)
      },
    )
    child.stdin.on('error', reject)
    child.stdin.end('opendirector\n')
  })
}

export function localChecker(resolve, now = Date.now) {
  let next = 0
  let pending = false
  let latest
  return (current) => {
    if (!current || !stable.test(current)) return {}
    if (!pending && now() >= next) {
      pending = true
      void resolve()
        .then(
          (version) => {
            latest = version
            next = now() + 24 * 3600000
          },
          () => {
            next = now() + 1800000
          },
        )
        .finally(() => {
          pending = false
        })
    }
    return { version: current, checking: pending, update: newer(current, latest) ? latest : undefined }
  }
}

const github = 'https://github.com/ThinkFlowLab/OpenDirector/releases/download/'
const atomgit = 'https://atomgit.com/Allen23333/OpenDirector/releases/download/'

export function hostPlatform(os = process.platform, arch = process.arch) {
  if (os === 'darwin' && arch === 'arm64') return 'macOS arm64'
  if (os === 'win32' && arch === 'x64') return 'Windows x64'
}

export function installerSources(version, platform, locale) {
  if (typeof version !== 'string' || version.length > 64 || !stable.test(version)) return []
  const suffix =
    platform === 'macOS arm64'
      ? 'mac-arm64-adhoc.dmg'
      : platform === 'Windows x64'
        ? 'win-x64-unsigned.exe'
        : null
  if (!suffix) return []
  const asset = 'v' + version + '/OpenDirector-v' + version + '-' + suffix
  return (locale === 'zh-CN' ? [atomgit, github] : [github]).map((base) => base + asset)
}

export function desktopInstaller(snapshot) {
  const url = installerSources(desktopOffer(snapshot), snapshot.platform, 'en-US')[0]
  if (url && url === snapshot.downloadUrl) return url
}

export function verifyUpgrade(input, offer, running) {
  if (
    !offer.update ||
    input?.version !== offer.version ||
    input?.update !== offer.update ||
    !newer(offer.version, offer.update) ||
    input.running?.pid !== running?.pid ||
    input.running?.url !== running?.url ||
    Boolean(input.running) !== Boolean(running)
  )
    throw Error('changed')
}
