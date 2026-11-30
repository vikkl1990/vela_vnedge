/** One authoritative map with a secondary symbol index. All normal Map mutations,
 * including restart loading and transaction rollback, maintain the same index. */
export class SymbolMap<T extends { symbol: string }> extends Map<number, T> {
  private symbols = new Map<string, Map<number, T>>();
  override set(id: number, value: T): this {
    const previous = this.get(id);
    if (previous && previous.symbol !== value.symbol) {
      const old = this.symbols.get(previous.symbol);
      old?.delete(id);
      if (!old?.size) this.symbols.delete(previous.symbol);
    }
    super.set(id, value);
    const group = this.symbols.get(value.symbol) ?? new Map<number, T>();
    group.set(id, value);
    // Changing an existing key's symbol must retain the authoritative Map's
    // insertion order. Normal quantity/partial-fill updates take the O(1) path.
    this.symbols.set(
      value.symbol,
      previous && previous.symbol !== value.symbol
        ? new Map([...this].filter(([, v]) => v.symbol === value.symbol))
        : group,
    );
    return this;
  }
  override delete(id: number): boolean {
    const previous = this.get(id);
    if (previous) {
      const group = this.symbols.get(previous.symbol);
      group?.delete(id);
      if (!group?.size) this.symbols.delete(previous.symbol);
    }
    return super.delete(id);
  }
  override clear(): void {
    super.clear();
    this.symbols.clear();
  }
  forSymbol(symbol: string): T[] {
    return [...(this.symbols.get(symbol)?.values() ?? [])];
  }
}
