import { OS_NAMES, type OperatingSystem } from '@shared/extensions/officialExtensions'

const PATHS: Record<OperatingSystem, JSX.Element> = {
  win32: <path d="M3 3h8.5v8.5H3zM12.5 3H21v8.5h-8.5zM3 12.5h8.5V21H3zM12.5 12.5H21V21h-8.5z" />,
  darwin: <path d="M16.7 12.7c0-2.5 2-3.7 2.1-3.8-1.2-1.7-3-1.9-3.600-2-1.500-.2-3 .9-3.700.9-.8 0-2-.9-3.200-.9-1.700 0-3.200 1-4.100 2.500-1.700 3-.400 7.500 1.200 10 .8 1.200 1.800 2.600 3.100 2.500 1.200-.1 1.700-.8 3.200-.8s1.900.8 3.200.8c1.400 0 2.200-1.200 3-2.400.9-1.400 1.300-2.700 1.400-2.800-.1 0-2.600-1-2.600-4zM14.300 5.300c.7-.8 1.100-2 1-3.100-1 0-2.200.7-2.900 1.500-.6.7-1.200 1.900-1 3 1.100.1 2.200-.6 2.900-1.400z" />,
  // A penguin: body with belly and eyes cut out, then feet
  linux: (
    <>
      <path fillRule="evenodd" d="M12 2c-3 0-4.500 2.300-4.500 5 0 1.600.1 2.600-.9 4.200C5.300 13.200 4.500 15 4.500 17c0 1 .2 1.800.6 2.500h13.800c.4-.7.6-1.500.6-2.500 0-2-.8-3.800-2.100-5.800-1-1.600-.9-2.600-.9-4.200 0-2.700-1.500-5-4.500-5zm0 9c-2 0-3.500 2.100-3.500 4.500S10 19.500 12 19.500s3.500-1.600 3.500-4S14 11 12 11zM10.200 5.700a1.100 1.300 0 100 2.600 1.100 1.300 0 000-2.600zm3.600 0a1.100 1.300 0 100 2.600 1.100 1.300 0 000-2.600z" />
      <path d="M3.500 20.500c0-1.300 1.800-2.500 3.500-2s2.500 2 2.500 3-1.500.8-3 .8-3-.5-3-1.800zM20.500 20.500c0-1.300-1.800-2.500-3.500-2s-2.500 2-2.500 3 1.500.8 3 .8 3-.5 3-1.800z" />
    </>
  ),
}

/** The operating systems an extension runs on, as small icons. */
export function OsIcons({ platforms }: { platforms: readonly OperatingSystem[] }): JSX.Element {
  const label = `Runs on ${platforms.map((platform) => OS_NAMES[platform]).join(', ')}`
  return (
    <span role="img" aria-label={label} title={label} className="shrink-0 inline-flex items-center gap-1 text-zinc-500">
      {platforms.map((platform) => (
        <svg key={platform} width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          {PATHS[platform]}
        </svg>
      ))}
    </span>
  )
}
