declare const brand: unique symbol;

/**
 * A value of type `T` that only a parsing constructor can make. Two brands
 * with different kinds are different types, though both are a `T` at run
 * time. The brand exists only for the compiler: nothing is stored on the value.
 *
 * A brand is applied with a type assertion, in the one function that checked
 * the value. Lint allows the assertion only in the files it lists in
 * biome.json.
 */
export type Brand<T, Kind extends string> = T & { readonly [brand]: Kind };
