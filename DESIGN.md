# Bala Code — Design System

Sources (Sameh, 2026-12-17): Google Stitch extract-design-md, tweakcn, Impeccable,
awesome-design-md, shadcn/ui, Magic UI, Open Props, Lucide Icons, chroma.js, Leonardo.

## Principles (anti "AI look")
- No purple/blue gradients, no glassmorphism, no glow shadows, no emoji as UI icons.
- One accent color (orange #FF7A1A), neutrals do the rest. Navy identity kept.
- Consistent spacing scale (4/8/12/16/24), radius 10-14, 1px borders, flat surfaces.
- Line icons only (Lucide style, inline SVG, currentColor).
- Typography: system Arabic stack, weight contrast (400/700), no decorative fonts in UI.
- Light and dark themes from the same tokens; contrast >= 4.5:1 for text (Leonardo/chroma method).

## Tokens
Dark:  bg #0A1228, surface #0F1B3D, surface-2 #142348, border #22336A,
       text #F5F6FA, muted #A8B4D8, accent #FF7A1A, on-accent #1A1206
Light: bg #F6F7FB, surface #FFFFFF, surface-2 #EEF1F8, border #D8DEEC,
       text #10182E, muted #4A5672, accent #E85D04, on-accent #FFFFFF

## Components (shadcn-style)
- Buttons: filled accent for primary, bordered surface for secondary, 40px min height.
- Inputs: surface bg, 1px border, accent focus ring 2px.
- Cards/messages: surface-2, 1px border, radius 12, padding 12-16.
- Sender colors: one hue per team member, text only, never background fills.
