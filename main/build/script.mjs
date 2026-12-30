// @ts-check
import child_process from 'child_process'
import fs from 'fs'
import electron from 'electron'
import esbuild from 'esbuild'

const isDev = !process.argv.includes('--prod')

if (process.platform === 'linux') {
  fs.mkdirSync('dist', { recursive: true })
  const cc = process.env.CC || 'gcc'
  const gccResult = child_process.spawnSync(
    cc,
    ['-O2', '-Wall', '-Wextra', 'native/dwm-overlay-watcher.c', '-o', 'dist/dwm-overlay-watcher', '-lX11'],
    { stdio: 'inherit' }
  )
  if (gccResult.status !== 0) {
    const detail = gccResult.error?.message ?? `exit status ${gccResult.status}`
    throw new Error(`Failed to compile native/dwm-overlay-watcher.c (${detail})`)
  }
}

const electronRunner = (() => {
  /** @type {child_process.ChildProcess | null} */
  let handle = null
  return {
    restart () {
      console.info('Restarting Electron process.')

      if (handle) handle.kill()
      const args = ['.']
      if (process.platform === 'linux') {
        args.unshift('--ozone-platform', 'x11')
      }
      handle = child_process.spawn(String(electron), args, {
        stdio: 'inherit'
      })
    }
  }
})()

const visionBuild = await esbuild.build({
  entryPoints: ['src/vision/link-worker.ts'],
  bundle: true,
  platform: 'node',
  outfile: 'dist/vision.js'
})

const mainContext = await esbuild.context({
  entryPoints: ['src/main.ts'],
  bundle: true,
  minify: !isDev,
  platform: 'node',
  external: ['electron', 'uiohook-napi', 'electron-overlay-window'],
  outfile: 'dist/main.js',
  define: {
    'process.env.STATIC': (isDev) ? '"../build/icons"' : '"."',
    'process.env.VITE_DEV_SERVER_URL': (isDev) ? '"http://localhost:5173"' : 'null'
  },
  plugins: (isDev) ? [{
    name: 'electron-runner',
    setup (build) {
      build.onEnd((result) => {
        if (!result.errors.length) electronRunner.restart()
      })
    }
  }] : []
})

if (isDev) {
  await mainContext.watch()
} else {
  await mainContext.rebuild()
  mainContext.dispose()
}
