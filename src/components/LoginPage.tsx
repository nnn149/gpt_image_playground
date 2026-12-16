import { useState, type FormEvent } from 'react'
import { useStore } from '../store'
import { t, useLanguage } from '../lib/i18n'
import { PasswordInput } from './PasswordInput'
import SilkBackdrop from './SilkBackdrop'

const INPUT_CLASS = 'input-field w-full h-11 px-3.5 text-base sm:text-sm placeholder:text-fg-faint aria-[invalid=true]:border-tone-red'

export default function LoginPage({ onLogin }: { onLogin: (name: string) => void }) {
  const language = useLanguage()
  const [error, setError] = useState<'enterUsername' | 'enterPassword' | 'accountNotFound' | 'accountInactive' | 'invalidCredentials' | 'unavailable' | 'rateLimited' | 'httpsRequired' | null>(null)
  const [busy, setBusy] = useState(false)

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    const fields = event.currentTarget.elements
    const username = fields.namedItem('username') as HTMLInputElement
    const password = fields.namedItem('password') as HTMLInputElement
    if (!username.value.trim()) {
      setError('enterUsername')
      username.focus()
      return
    }
    if (!password.value) {
      setError('enterPassword')
      password.focus()
      return
    }
    if (!window.isSecureContext) {
      setError('httpsRequired')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userName: username.value.trim(), password: password.value }),
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
      })
      if (response.status === 401) {
        const reason = await response.text()
        if (reason === 'accountNotFound' || reason === 'accountInactive') {
          setError(reason)
          username.select()
          return
        }
        setError('invalidCredentials')
        password.select()
        return
      }
      if (response.status === 429) {
        setError('rateLimited')
        return
      }
      if (!response.ok || !response.headers.get('content-type')?.startsWith('text/plain')) throw new Error(`HTTP ${response.status}`)
      const account = await response.text()
      if (!account) throw new Error('登录响应缺少账号')
      onLogin(account)
    } catch (err) {
      console.warn('域登录失败：', err)
      setError('unavailable')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 flex flex-col overflow-y-auto text-fg">
      <div className="safe-area-top shrink-0 border-b border-line bg-chrome/80 backdrop-blur">
        <div className="safe-area-x safe-header-inner mx-auto flex max-w-7xl items-center justify-between gap-2">
          <div className="text-[17px] font-bold tracking-tight sm:text-lg">
            {t('common.appName')}
          </div>
          <button
            type="button"
            onClick={() => useStore.getState().setSettings({ language: language === 'en' ? 'zh-CN' : 'en' })}
            className="flex shrink-0 items-center gap-2 rounded-lg p-2 text-sm text-fg-secondary transition-colors hover:bg-fill hover:text-fg"
            lang={language === 'en' ? 'zh-CN' : 'en'}
          >
            <svg className="h-4 w-4 max-[359px]:hidden" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <circle cx="12" cy="12" r="9.5" />
              <ellipse cx="12" cy="12" rx="4" ry="9.5" />
              <path d="M2.5 12h19" />
            </svg>
            {language === 'en' ? '简体中文' : 'English'}
          </button>
        </div>
      </div>
      <main className="safe-area-x group relative isolate grid grow shrink-0 place-items-center overflow-hidden py-8 pb-[calc(2rem+var(--safe-area-bottom))] sm:pb-20">
        <SilkBackdrop />
        <form
          className="relative w-full max-w-[404px] rounded-3xl border border-line bg-card p-6 shadow-[0_8px_32px_rgb(0,0,0,0.05)] sm:p-8"
          noValidate aria-busy={busy} onSubmit={handleSubmit} onInput={() => setError(null)}
        >
          <svg viewBox="0 0 56 48" className="mx-auto h-12 w-14 text-blue-500" fill="currentColor" aria-hidden="true">
            <path className="origin-[17px_39px] motion-safe:transition-transform motion-safe:duration-500 motion-safe:group-focus-within:-rotate-6" opacity=".35" d="M16 44 2 12a3 3 0 0 1 2-4l13-5a3 3 0 0 1 4 2l13 32z" />
            <rect x="16" y="3" width="20" height="41" rx="3" opacity=".7" />
            <path className="origin-[19px_39px] motion-safe:transition-transform motion-safe:duration-500 motion-safe:group-focus-within:rotate-6" d="M16 44 34 8a3 3 0 0 1 4-1l13 7a3 3 0 0 1 1 4L39 42a4 4 0 0 1-3 2z" />
            <circle cx="24" cy="38" r="2" className="fill-white" />
          </svg>
          <h1 className="mt-3 text-center text-2xl font-bold tracking-tight">
            {t('login.welcome')}
          </h1>
          <label htmlFor="username" className="mt-7 mb-2 block text-sm font-medium text-fg-body">{t('login.username')}</label>
          <input
            id="username" name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} readOnly={busy} required
            className={INPUT_CLASS} placeholder={t('login.enterUsername')}
            aria-invalid={error === 'enterUsername' || error === 'accountNotFound' || error === 'accountInactive' || error === 'invalidCredentials'}
            aria-describedby="login-error"
          />
          <label htmlFor="password" className="mt-5 mb-2 block text-sm font-medium text-fg-body">{t('login.password')}</label>
          <PasswordInput
            id="password" name="password" autoComplete="current-password" readOnly={busy} required
            className={INPUT_CLASS} placeholder={t('login.enterPassword')}
            aria-invalid={error === 'enterPassword' || error === 'invalidCredentials'}
            aria-describedby="login-error"
            showLabel={t('login.showPassword')} hideLabel={t('login.hidePassword')}
          />
          <p id="login-error" role="alert" className="min-h-7 py-1 text-sm text-tone-red">{error && t(`login.${error}`)}</p>
          <button type="submit" disabled={busy} className="btn-primary disabled:cursor-wait disabled:opacity-60 flex h-11 w-full items-center justify-center rounded-xl text-sm font-medium transition-colors">
            {t(busy ? 'login.signingIn' : 'login.signIn')}
          </button>
        </form>
      </main>
    </div>
  )
}
