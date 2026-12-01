# Pairly

**Photograph the sock pile, get the pairs.**

Pairing socks is the most tedious part of laundry, and the odd sock always vanishes. Spread your clean socks out (not touching), take one photo from above, and Pairly outlines every sock and numbers the pairs. Odd socks get a red **?**, and you can save them to the **Lonely socks** drawer. On the next laundry day, Pairly checks every new photo against the drawer and stars any sock that matches one waiting there.

**Try it:** https://rsk0110.github.io/pairly/ (no socks handy? tap **Try a sample pile**)

## How it works

All of it runs in the browser on raw pixels, with no AI service and no upload.

1. **Find the floor:** fit a lighting-aware model of the background colour (a plane per Lab channel, least squares on the image border). Anything that differs from that model by more than the floor's own variation counts as "not floor".
2. **Find the socks:** clean the mask (open, then close) and take connected components above a minimum size. Shapes much bigger than a typical sock and not elongated are flagged as "socks touching".
3. **Describe each sock:**
   - a lighting-robust colour histogram (12 hues × 4 lightness levels, plus grey bins)
   - a texture score (stripes and dots score high)
   - its size and elongation
4. **Pair them:** pairs are chosen to minimise the total distance between partners.
   - It's exact for up to 16 socks (dynamic programming over subsets), and greedy with 2-swap improvement above that.
   - A sock is left unpaired rather than forced into a bad pair.
5. **Remember:** odd socks are stored (thumbnail + description) in the browser's local storage. Later photos are matched against them.

You can fix any mistake: tap two socks to pair them, or tap a paired sock to split it.

## Testing and what changed

Pairly is tested on generated sock piles with a known answer (`src/sample.js` draws socks with stripes, dots and two-tone heels on a textured floor, with noise and uneven light). The first version was perfect on a plain, evenly lit floor, so we built harder scenes that real photos produce and measured each one on 5 random piles:

| Scene | First version | Now |
|---|---|---|
| Plain wooden floor | 5/5 | 5/5 |
| Strong shadow across the pile | 2/5 | **5/5** |
| Two socks touching side by side | 0/5 | **5/5** |
| White bedsheet (white socks on white) | 0/5 | still misses white socks, **0 wrong pairs**, and warns |

What changed:

1. **Shadows:** the single lighting plane became a coarse grid of floor colour (median of clearly-floor pixels per cell, filled under socks, bilinearly interpolated). Each sock's lightness is also corrected by the floor brightness around it, so a sock in shadow still matches its partner in the light.
2. **Touching socks:** an oversized blob is split in up to three ways:
   - by erosion, when there's a neck between the socks
   - by neighbourhood-averaged colour (11 × 11 box means, so stripes and dots don't split a single sock), when the socks differ
   - along its long axis, when two identical socks lie together (they're a pair anyway)
3. **White on white:** some socks are invisible against the background. Rather than guess, Pairly detects a very light surface and suggests a darker one.

An earlier round of testing fixed light socks being missed on a light floor (the threshold now comes from how much the floor itself varies, not from the darkest socks). It also fixed tapping a badge missing L-shaped socks, whose centre can lie outside the sock.

`npm test` runs 27 checks, including all of the scenes above. In the browser a 900 × 680 photo takes about 0.5 s.

## Limits

- Socks need to be spread out and not touching, on a fairly plain surface.
- Pairs that differ only by a small logo, or socks the same colour as the floor, can confuse it, so check results marked "check this one".

## Develop

```bash
python -m http.server 8000   # open http://localhost:8000
npm test
```

## AI disclosure

Built with Claude (Anthropic) as an AI coding assistant. Pairly itself uses classic computer vision, not AI models.

## License

MIT
