interface LocalFont {
  family: string
  blob(): Promise<Blob>
}

const fontAccess = () =>
  window as Window & { queryLocalFonts?: () => Promise<LocalFont[]> }

export function canQueryLocalFonts(): boolean {
  return typeof window !== 'undefined' && !!fontAccess().queryLocalFonts
}

export async function queryLocalFonts(): Promise<LocalFont[]> {
  return (await fontAccess().queryLocalFonts?.()) ?? []
}

export async function getGrantedLocalFonts(): Promise<LocalFont[]> {
  if (!canQueryLocalFonts()) return []
  try {
    // The browser only grants this permission via an explicit picker action.
    const permission = await navigator.permissions.query({
      name: 'local-fonts' as PermissionName,
    })
    if (permission.state === 'granted') return await queryLocalFonts()
  } catch {
    // Unsupported permission, revoked access, or a restricted browser context.
  }
  return []
}
