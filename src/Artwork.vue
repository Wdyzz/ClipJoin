<template>
  <svg viewBox="0 0 280 152" aria-hidden="true" class="artwork">
    <defs>
      <linearGradient id="film" x1="0" y1="0" x2="0.9" y2="1">
        <stop stop-color="#9fa8ff" />
        <stop offset=".46" stop-color="#7473fc" />
        <stop offset="1" stop-color="#4841db" />
      </linearGradient>
      <linearGradient id="sky" x2=".3" y2="1">
        <stop stop-color="#d4e0ff" />
        <stop offset="1" stop-color="#9192f9" />
      </linearGradient>
      <linearGradient id="light" x1=".2" y1="0" x2=".7" y2=".9">
        <stop stop-color="#ffffff" />
        <stop offset="1" stop-color="#e5e7ff" />
      </linearGradient>
      <filter id="shadow" x="-50%" y="-60%" width="210%" height="240%">
        <feDropShadow dx="0" dy="8" stdDeviation="7" flood-color="#413cb8" flood-opacity=".21" />
      </filter>
      <pattern id="holes" patternUnits="userSpaceOnUse" width="14" height="7">
        <rect x="2" y="1" width="8" height="5" rx="1.6" fill="white" opacity=".74" />
      </pattern>
    </defs>
    <ellipse cx="140" cy="129" rx="96" ry="7" fill="#e8eaff" />
    <g transform="translate(44 41) rotate(-14 55 40)">
      <rect width="105" height="78" rx="11" fill="#a6b4fa" />
      <rect x="4" y="4" width="97" height="70" rx="8" fill="url(#sky)" />
      <circle cx="24" cy="26" r="9" fill="#f2f5ff" />
      <path d="M4 58L41 32L95 71H11Q4 71 4 64Z" fill="#8692ed" />
    </g>
    <g transform="translate(147 36) rotate(15 45 40)">
      <rect width="88" height="78" rx="11" fill="#b1a7f8" />
      <rect x="4" y="4" width="80" height="70" rx="8" fill="#dcd7ff" />
      <g stroke="#9889f0" stroke-width="4" stroke-linecap="round">
        <path d="M52 31V49M60 19V59M68 26V52M76 34V44" />
      </g>
    </g>
    <g transform="translate(78 28) rotate(-5 62 47)" filter="url(#shadow)">
      <rect width="124" height="94" rx="14" fill="url(#film)" stroke="#f9fbff" stroke-width="2.5" />
      <rect x="12" y="7" width="100" height="7" fill="url(#holes)" />
      <rect x="12" y="77" width="100" height="7" fill="url(#holes)" />
      <path d="M51 33Q51 28 56 31L80 45Q84 47 80 50L56 64Q51 67 51 61Z" fill="url(#light)" />
    </g>
    <g filter="url(#shadow)">
      <circle cx="196" cy="109" r="23" fill="white" />
      <path
        d="M196 120V98M187 107L196 98L205 107"
        fill="none"
        stroke="#6158f4"
        stroke-width="4.7"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </g>
    <path
      fill="#9b99ff"
      d="M53 15Q54 25 64 26Q54 27 53 37Q52 27 42 26Q52 25 53 15M246 86Q247 94 255 95Q247 96 246 104Q245 96 237 95Q245 94 246 86"
    />
    <g fill="#c3c5ff">
      <circle cx="207" cy="19" r="4" />
      <circle cx="26" cy="77" r="3" />
      <circle cx="250" cy="52" r="2.5" />
    </g>
  </svg>
</template>
