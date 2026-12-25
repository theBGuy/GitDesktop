// Import-free on purpose: scripts/open-claims.test.mjs imports this file
// straight from src/ under Node's type stripping, which resolves no aliases.

/**
 * Request order across the repo opens one owner makes, checked together with an
 * interaction epoch. Recents writes serialize, so an earlier open would otherwise
 * land first and retire the newer one through the epoch check; numbering the
 * requests keeps the latest the winner. Every request takes its place from one
 * counter, and `latest` is the place of the newest CLAIMED one, so a reserved
 * place that never claims retires nothing. A request that can claim only later
 * reserves at the request and claims that place: a fresh one would outrank every
 * request made in between. Opens made outside it aren't numbered: they retire
 * pending ones through the epoch instead.
 */
export function createOpenClaims(getEpoch: () => number) {
  let issued = 0;
  let latest = 0;
  return {
    /** Claims an open at its REQUEST: the check passes only while no newer open
     *  was claimed and the epoch hasn't moved. */
    claim: (): (() => boolean) => {
      const request = ++issued;
      latest = request;
      const epoch = getEpoch();
      return () => request === latest && getEpoch() === epoch;
    },
    /** Takes a place at the REQUEST without claiming it, for a request that may
     *  turn out to be no open. Calling the result claims that place: null once a
     *  newer open was claimed or the epoch moved since the reservation, else the
     *  check `claim` returns, which retires every older claim. */
    reserve: (): (() => (() => boolean) | null) => {
      const request = ++issued;
      const epoch = getEpoch();
      return () => {
        if (latest > request || getEpoch() !== epoch) return null;
        latest = request;
        return () => request === latest && getEpoch() === epoch;
      };
    },
    /** Detects a newer open or navigation WITHOUT claiming one, for a caller
     *  whose wait may end in something other than an open. */
    watermark: (): (() => boolean) => {
      const seen = latest;
      const epoch = getEpoch();
      return () => latest === seen && getEpoch() === epoch;
    },
    /** Takes a place at the REQUEST like `reserve`, for a request whose wait a
     *  navigation must not retire. `stands` fails only once an open requested
     *  later is claimed, and `unmoved` once the epoch moved since the request.
     *  `claim` is null once it no longer stands, else it claims that place and
     *  returns the check `claim` returns, its epoch read at the CLAIM. A place that
     *  still stands may be claimed again, which reads the epoch anew. */
    reserveOrder: () => {
      const request = ++issued;
      const requestEpoch = getEpoch();
      const stands = () => latest <= request;
      return {
        stands,
        unmoved: () => getEpoch() === requestEpoch,
        claim: (): (() => boolean) | null => {
          if (!stands()) return null;
          latest = request;
          const epoch = getEpoch();
          return () => request === latest && getEpoch() === epoch;
        },
      };
    },
    /** Claims an open at its REQUEST, ignoring the epoch: the check fails only
     *  once a newer open is claimed, for a caller whose wait a re-selection of
     *  its own row must not retire. */
    claimOrder: (): (() => boolean) => {
      const request = ++issued;
      latest = request;
      return () => request === latest;
    },
  };
}
