// Generated from tokens.json by scripts/generate.ts. Do not edit.

export const theme = {
  "color": {
    "light": {
      "surface.page": "#FAFAF9",
      "surface.card": "#FFFFFF",
      "surface.sunken": "#F3F3F1",
      "surface.grouped": "#F3F3F1",
      "overlay.scrim": "rgba(28,28,26,0.35)",
      "control.selected": "#FFFFFF",
      "line": "#E7E6E3",
      "text.primary": "#1C1C1A",
      "text.secondary": "#55544F",
      "text.muted": "#6B6A65",
      "accent": "#2747D9",
      "accent.on": "#FFFFFF",
      "accent.soft": "#EEF1FD",
      "status.needsYou": "#B45309",
      "status.needsYou.soft": "#FDF3E3",
      "status.done": "#15803D",
      "status.failed": "#B42318",
      "diff.added": "#15803D",
      "diff.removed": "#B4443C",
      "qr.surface": "#FFFFFF",
      "qr.module": "#1C1C1A",
      "brand.coat": "#F3EFE8",
      "brand.ink": "#1C1C1A",
      "brand.leaf": "#15803D"
    },
    "dark": {
      "surface.page": "#141413",
      "surface.card": "#1C1C1B",
      "surface.sunken": "#262624",
      "surface.grouped": "#141413",
      "overlay.scrim": "rgba(0,0,0,0.5)",
      "control.selected": "#474641",
      "line": "#34332F",
      "text.primary": "#ECEBE7",
      "text.secondary": "#BDBBB4",
      "text.muted": "#A2A099",
      "accent": "#8EA2FF",
      "accent.on": "#10131F",
      "accent.soft": "#232A4D",
      "status.needsYou": "#F2A65A",
      "status.needsYou.soft": "#3A2A17",
      "status.done": "#6CCB8A",
      "status.failed": "#F28B82",
      "diff.added": "#6CCB8A",
      "diff.removed": "#F0918A",
      "qr.surface": "#FFFFFF",
      "qr.module": "#1C1C1A",
      "brand.coat": "#ECEBE7",
      "brand.ink": "#1C1C1B",
      "brand.leaf": "#6CCB8A"
    }
  },
  "font": {
    "sans": "InstrumentSans",
    "mono": "IBMPlexMono"
  },
  "text": {
    "caption": {
      "size": 12,
      "leading": 1.5
    },
    "secondary": {
      "size": 13,
      "leading": 1.6
    },
    "body": {
      "size": 14,
      "leading": 1.6
    },
    "reading": {
      "size": 16,
      "leading": 1.75
    },
    "heading": {
      "size": 16,
      "leading": 1.5
    },
    "title": {
      "size": 20,
      "leading": 1.4
    },
    "display": {
      "size": 26,
      "leading": 1.3
    }
  },
  "textScale": {
    "small": {
      "caption": 12,
      "secondary": 12,
      "body": 13,
      "reading": 14,
      "heading": 15,
      "title": 18,
      "display": 24
    },
    "standard": {
      "caption": 12,
      "secondary": 13,
      "body": 14,
      "reading": 16,
      "heading": 16,
      "title": 20,
      "display": 26
    },
    "large": {
      "caption": 14,
      "secondary": 15,
      "body": 16,
      "reading": 18,
      "heading": 18,
      "title": 22,
      "display": 30
    }
  },
  "weight": {
    "regular": 400,
    "medium": 500,
    "semibold": 600
  },
  "space": {
    "1": 4,
    "2": 8,
    "3": 12,
    "4": 16,
    "6": 24,
    "8": 32,
    "12": 48
  },
  "radius": {
    "mark": 6,
    "row": 8,
    "button": 10,
    "card": 12,
    "sheet": 16,
    "full": 9999
  },
  "motion": {
    "small": 120,
    "panel": 200
  },
  "easing": {
    "standard": {
      "damping": 26,
      "stiffness": 340,
      "mass": 0.9
    },
    "snappy": {
      "damping": 20,
      "stiffness": 420,
      "mass": 0.8
    }
  },
  "shadow": {
    "overlay": {
      "light": {
        "shadowColor": "#1C1C1A",
        "shadowOffset": {
          "width": 0,
          "height": 4
        },
        "shadowOpacity": 0.08,
        "shadowRadius": 16,
        "elevation": 4
      },
      "dark": {
        "shadowColor": "#000000",
        "shadowOffset": {
          "width": 0,
          "height": 8
        },
        "shadowOpacity": 0.45,
        "shadowRadius": 24,
        "elevation": 8
      }
    }
  },
  "size": {
    "touch": 44,
    "readingWidth": 720,
    "readingWidthWide": 960
  }
} as const;
