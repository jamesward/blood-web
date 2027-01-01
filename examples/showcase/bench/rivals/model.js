// The rows in `examples/showcase/bench/model.blood`, field for field.
const FIRST = ["Ada", "Grace", "Edsger", "Barbara", "Alan", "Radia", "Donald", "Frances"]
const LAST = ["Lovelace", "Hopper", "Dijkstra", "Liskov", "Turing", "Perlman", "Knuth", "Allen"]
const SHOWS = ["Evening tour", "Matinee", "Closing night", "Workshop"]

export const orders = (n) =>
  Array.from({ length: n }, (_, i) => ({
    id: 10000 + i * 7,
    customer: `${FIRST[i % 8]} ${LAST[(Math.floor(i / 8) + i) % 8]}`,
    show: SHOWS[i % 4],
    seat: (i % 240) + 1,
    cents: 1800 + (i % 5) * 450,
    paid: i % 6 !== 0,
  }))
