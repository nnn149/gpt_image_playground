import { useEffect, useRef, useState } from 'react'
import { DOMAIN_LOGIN, domainSession } from '../lib/domainSession'
import { syncDomainData } from '../runtime/domainSync'
import { syncCloudData, useStore } from '../store'
import { setUpdateModalOpen, useReleaseUpdates } from '../hooks/useReleaseUpdates'
import { getAgentConversationDisplayTitle } from '../lib/agentConversationState'
import { getPageScroller, getPageScrollTop } from '../lib/pageScroll'
import { isPresetConfigOnlyEnabled } from '../lib/presetConfig'
import { shouldShowUpdate } from '../lib/releaseUpdates'
import { hasSyncContentSelected, validateSyncConnectionConfig } from '../lib/syncConfig'
import { useSyncStatus } from '../lib/syncStateStorage'
import { dismissAllTooltips } from '../lib/tooltipDismiss'
import { TooltipButton } from './TooltipButton'
import HelpModal from './HelpModal'
import HistoryModal from './HistoryModal'
import { useFavoriteCollectionTitle } from './FavoriteCollections'
import { CloudSyncIcon, EditIcon, HelpCircleIcon, HistoryIcon, SettingsIcon } from './icons'
import { t, useLanguage } from '../lib/i18n'

export default function Header({ account, onLogout }: { account: string | null, onLogout: () => void }) {
  useLanguage()
  const appMode = useStore((s) => s.appMode)
  const setAppMode = useStore((s) => s.setAppMode)
  const setShowSettings = useStore((s) => s.setShowSettings)
  const setConfirmDialog = useStore((s) => s.setConfirmDialog)
  const syncConfig = useStore((s) => s.syncConfig)
  const syncing = useSyncStatus((s) => s.syncing)
  const agentMobileHeaderVisible = useStore((s) => s.agentMobileHeaderVisible)
  const agentConversations = useStore((s) => s.agentConversations)
  const activeAgentConversationId = useStore((s) => s.activeAgentConversationId)
  const filterFavorite = useStore((s) => s.filterFavorite)
  const activeFavoriteCollectionId = useStore((s) => s.activeFavoriteCollectionId)
  const activeConversation = agentConversations.find((item) => item.id === activeAgentConversationId)
  const favoriteCollectionTitle = useFavoriteCollectionTitle()
  const showFavoriteCollectionTitle = appMode === 'gallery' && Boolean(activeFavoriteCollectionId)
  const latestRelease = useReleaseUpdates((s) => s.releases[0])
  const hasUpdate = useReleaseUpdates((s) => shouldShowUpdate(s.releases[0], __APP_VERSION__, s.ignoredVersion))
  const [showHelp, setShowHelp] = useState(false)
  const [hintVisible, setHintVisible] = useState(false)
  const [scrollDirection, setScrollDirection] = useState<'up' | 'down'>('up')
  const [showHistoryModal, setShowHistoryModal] = useState(false)
  const historyButtonRef = useRef<HTMLSpanElement>(null)
  const createConversation = useStore((s) => s.createAgentConversation)
  const privacyModeEpoch = useStore((s) => s.privacyModeEpoch)
  const [popupEpoch, setPopupEpoch] = useState(privacyModeEpoch)
  // 进入隐私模式时在渲染中直接关闭帮助和历史弹窗；整个顶栏不重新挂载
  if (popupEpoch !== privacyModeEpoch) {
    setPopupEpoch(privacyModeEpoch)
    setShowHelp(false)
    setShowHistoryModal(false)
  }

  // 页面滚动条的起点随顶栏实际高度变化（index.css 的 --header-height），窄屏以外 CSS 不使用这个标记
  const headerState = appMode === 'agent' && !agentMobileHeaderVisible
    ? 'hidden'
    : appMode === 'gallery' && scrollDirection === 'down' ? 'compact' : undefined
  useEffect(() => {
    const root = document.documentElement
    if (headerState) root.dataset.header = headerState
    else delete root.dataset.header
  }, [headerState])

  useEffect(() => {
    if (appMode === 'agent') {
      setScrollDirection('up')
      return
    }

    let lastScrollY = getPageScrollTop()
    let ticking = false

    const handleScroll = () => {
      if (!ticking) {
        window.requestAnimationFrame(() => {
          const currentScrollY = getPageScrollTop()
          if (currentScrollY < 20) {
            setScrollDirection('up')
          } else if (currentScrollY > lastScrollY + 10) {
            setScrollDirection('down')
          } else if (currentScrollY < lastScrollY - 10) {
            setScrollDirection('up')
          }
          lastScrollY = currentScrollY
          ticking = false
        })
        ticking = true
      }
    }

    const scroller = getPageScroller()
    scroller.addEventListener('scroll', handleScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', handleScroll)
  }, [appMode])

  useEffect(() => {
    if (appMode === 'agent' && !agentMobileHeaderVisible) {
      setHintVisible(true)
      const timer = setTimeout(() => {
        setHintVisible(false)
      }, 1500)
      return () => clearTimeout(timer)
    }
  }, [appMode, agentMobileHeaderVisible])

  const canDirectSync = DOMAIN_LOGIN || (!validateSyncConnectionConfig(syncConfig) && hasSyncContentSelected(syncConfig, isPresetConfigOnlyEnabled()))

  const handleQuickSyncClick = () => {
    dismissAllTooltips()
    if (!canDirectSync) {
      setShowSettings(true, 'sync')
      return
    }
    if (DOMAIN_LOGIN) void syncDomainData(true)
    else void syncCloudData({ reason: 'manual' })
  }

  return (
    <>
      <header data-no-drag-select className={`safe-area-top pr-[var(--page-scrollbar-width)] fixed top-0 left-0 right-0 z-40 bg-chrome/80 backdrop-blur border-b border-line transition-transform duration-300 ease-in-out ${appMode === 'agent' && !agentMobileHeaderVisible ? '-translate-y-full sm:translate-y-0' : 'translate-y-0'}`}>
        <div className="safe-area-x safe-header-inner max-w-7xl mx-auto flex items-center justify-between relative">
          <div className="flex-1 min-w-0 pr-2 flex items-center gap-2">
            <h1 className="inline-flex min-w-0 items-start relative mr-2">
              {showFavoriteCollectionTitle && (
                <span className="min-w-0 truncate text-[17px] font-bold tracking-tight text-fg sm:hidden">{favoriteCollectionTitle}</span>
              )}
              <span className={`text-[17px] sm:text-lg font-bold tracking-tight text-fg ${showFavoriteCollectionTitle ? 'hidden sm:inline' : ''}`}>
                {t('common.appName')}
              </span>
              {/* 透明伪元素把点击区域扩大到 32px 以上，外观不变 */}
              {hasUpdate && latestRelease && (
                <TooltipButton
                  tooltip={t('header.newVersion', { tag: latestRelease.tag })}
                  onClick={() => setUpdateModalOpen(true)}
                  wrapperClassName="absolute -right-1 -top-1 translate-x-full -translate-y-1/4 inline-flex"
                  className="px-1 py-0.5 rounded-[4px] border border-red-500/30 text-[9px] font-black btn-danger transition-all animate-fade-in leading-none shadow-sm before:absolute before:left-0 before:-right-[9px] before:-inset-y-[9px] before:content-['']"
                >
                  NEW
                </TooltipButton>
              )}
            </h1>
            {appMode === 'agent' && <div className="hidden sm:flex items-center gap-1 relative">
              <span ref={historyButtonRef} className="inline-flex">
                <TooltipButton
                  tooltip={t('header.history')}
                  onClick={() => setShowHistoryModal((visible) => !visible)}
                  className="p-1.5 text-fg-muted hover:text-fg hover:bg-fill rounded-lg transition-colors"
                >
                  <HistoryIcon className="w-5 h-5" />
                </TooltipButton>
              </span>
              <TooltipButton
                tooltip={t('common.newChat')}
                onClick={() => {
                  setAppMode('agent')
                  createConversation()
                }}
                className="p-1.5 text-fg-muted hover:text-fg hover:bg-fill rounded-lg transition-colors"
              >
                <EditIcon className="w-5 h-5" />
              </TooltipButton>
              {showHistoryModal && (
                <HistoryModal onClose={() => setShowHistoryModal(false)} ignoreOutsideClickRef={historyButtonRef} />
              )}
            </div>}
          </div>
          {appMode === 'agent' && activeConversation && (
            <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 hidden sm:flex max-w-[30%]">
              <button
                type="button"
                onClick={() => {
                  setShowHistoryModal(true)
                  // Use setTimeout to ensure HistoryModal is mounted before setting editing id
                  setTimeout(() => {
                    useStore.getState().setAgentEditingConversationId(activeConversation.id)
                  }, 0)
                }}
                className="text-sm font-semibold text-fg-body truncate hover:bg-fill px-2 py-1 rounded transition-colors"
              >
                {getAgentConversationDisplayTitle(activeConversation) || 'Agent'}
              </button>
            </div>
          )}
          {showFavoriteCollectionTitle && (
            <div className="absolute left-1/2 top-1/2 hidden max-w-[30%] -translate-x-1/2 -translate-y-1/2 sm:flex">
              <div className="truncate rounded px-2 py-1 text-sm font-semibold text-fg-body">
                {favoriteCollectionTitle}
              </div>
            </div>
          )}
          <div className="hidden sm:flex items-center gap-1 rounded-xl border border-transparent bg-fill p-1 mr-4">
            <button
              type="button"
              onClick={() => setAppMode('gallery')}
              className={`px-4 py-1.5 rounded-lg text-sm transition-colors ${appMode === 'gallery' ? 'raised text-fg font-medium' : 'text-fg-muted hover:text-fg'}`}
            >
              {t('header.gallery')}
            </button>
            <button
              type="button"
              onClick={() => setAppMode('agent')}
              className={`px-4 py-1.5 rounded-lg text-sm transition-colors ${appMode === 'agent' ? 'raised text-fg font-medium' : 'text-fg-muted hover:text-fg'}`}
            >
              {t('common.agent')}
            </button>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {(DOMAIN_LOGIN || syncConfig.enabled) && (
              <TooltipButton
                tooltip={canDirectSync ? t('common.syncNow') : t('header.setUpCloudSync')}
                ariaLabel={t('common.cloudSync')}
                onClick={handleQuickSyncClick}
                disabled={syncing}
                className="p-2 rounded-lg hover:bg-fill transition-colors disabled:opacity-50"
              >
                <CloudSyncIcon className={`w-5 h-5 text-fg-secondary ${syncing ? 'animate-pulse text-tone-blue' : ''}`} />
              </TooltipButton>
            )}
            <TooltipButton
              tooltip={t('header.help')}
              onClick={() => {
                dismissAllTooltips()
                setShowHelp(true)
              }}
              className="p-2 rounded-lg hover:bg-fill transition-colors"
            >
              <HelpCircleIcon className="w-5 h-5 text-fg-secondary" />
            </TooltipButton>
            <TooltipButton
              tooltip={t('common.settings')}
              onClick={() => setShowSettings(true)}
              className="p-2 rounded-lg hover:bg-fill transition-colors"
            >
              <SettingsIcon className="w-5 h-5 text-fg-secondary" />
            </TooltipButton>
            {account && <TooltipButton
              tooltip={t('login.signOut')}
              onClick={() => setConfirmDialog({
                title: t('login.signOut'),
                message: t('login.confirmSignOut', { account }),
                confirmText: t('login.signOut'),
                awaitAction: true,
                action: async () => {
                  try {
                    const response = await fetch('/api/auth/logout', {
                      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Gateway-Binding': domainSession.binding }, redirect: 'error', signal: AbortSignal.timeout(8000),
                    })
                    if (response.status !== 204) throw new Error(`HTTP ${response.status}`)
                    onLogout()
                  } catch (err) {
                    console.warn('退出登录失败：', err)
                    useStore.getState().showToast(t('login.signOutFailed'), 'error')
                  }
                },
              })}
              className="p-2 rounded-lg hover:bg-fill transition-colors"
            >
              <svg className="h-5 w-5 text-fg-secondary" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5m6-13 5 5-5 5m5-5H9" />
              </svg>
            </TooltipButton>}
          </div>
        </div>
        {/* 这一行的高度与 index.css 的 --header-row2-height、下方占位块的第二行一致，改动尺寸时需同步 */}
        <div className={`safe-area-x sm:hidden overflow-hidden transition-all duration-300 ease-in-out ${appMode === 'gallery' && scrollDirection === 'down' ? 'max-h-0 opacity-0 pb-0' : 'max-h-20 opacity-100 pb-2'}`}>
          <div className="grid grid-cols-2 gap-1 rounded-xl border border-transparent bg-fill p-1 mx-2">
            <button
              type="button"
              onClick={() => setAppMode('gallery')}
              className={`px-4 py-1.5 rounded-lg text-sm transition-colors ${appMode === 'gallery' ? 'raised text-fg font-medium' : 'text-fg-muted hover:text-fg'}`}
            >
              {t('header.gallery')}
            </button>
            <button
              type="button"
              onClick={() => setAppMode('agent')}
              className={`px-4 py-1.5 rounded-lg text-sm transition-colors ${appMode === 'agent' ? 'raised text-fg font-medium' : 'text-fg-muted hover:text-fg'}`}
            >
              {t('common.agent')}
            </button>
          </div>
        </div>
      </header>
      
      {/* Agent 模式下顶栏上推隐藏时的提示；停在 --safe-area-top 下方，客户端不被标题栏挡住 */}
      <div className={`fixed top-0 left-0 right-0 pr-[var(--page-scrollbar-width)] z-30 flex justify-center pointer-events-none transition-all duration-300 ease-in-out sm:hidden ${appMode === 'agent' && hintVisible && !agentMobileHeaderVisible ? 'translate-y-[var(--safe-area-top)] opacity-100' : '-translate-y-full opacity-0'}`}>
        <div className="bg-scrim-strong backdrop-blur-sm text-white text-xs px-3 py-1.5 rounded-b-xl shadow-lg">
          {t('header.pullDownToShowTheToolbar')}
        </div>
      </div>

      <div className={`safe-area-top invisible pointer-events-none transition-all duration-300 ease-in-out ${appMode === 'agent' && !agentMobileHeaderVisible ? 'max-h-0 sm:max-h-[500px] opacity-0 sm:opacity-100 overflow-hidden sm:overflow-visible' : 'max-h-[500px] opacity-100'}`} aria-hidden="true">
        <div className="safe-header-inner" />
        <div className={`safe-area-x sm:hidden overflow-hidden transition-all duration-300 ease-in-out ${appMode === 'gallery' && scrollDirection === 'down' ? 'max-h-0 pb-0' : 'max-h-20 pb-2'}`}>
          <div className="p-1">
            <div className="py-1.5 text-sm">{t('header.placeholder')}</div>
          </div>
        </div>
      </div>
      {showHelp && <HelpModal appMode={appMode} isFavoriteCollectionOverview={appMode === 'gallery' && filterFavorite && !activeFavoriteCollectionId} onClose={() => setShowHelp(false)} />}
    </>
  )
}
