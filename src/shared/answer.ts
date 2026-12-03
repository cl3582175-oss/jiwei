/** Remove displayed citation numbers when copying or explicitly saving an answer. */
export const stripCites = (s: string): string => s.replace(/\[(\d{1,2})\]/g, '').replace(/[ \t]+\n/g, '\n')
