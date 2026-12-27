const B: u32 = 16u;
struct Parameters {
  width: u32,
  pivot: u32,
  phase: u32,
  _padding: u32,
}
@group(0) @binding(0) var<storage, read_write> matrix: array<u32>;
@group(0) @binding(1) var<uniform> params: Parameters;
var<workgroup> left_block: array<u32, 256>;
var<workgroup> right_block: array<u32, 256>;
var<workgroup> current_block: array<u32, 256>;

fn address(block_y: u32, block_x: u32, cell_y: u32, cell_x: u32) -> u32 {
  return (block_y * B + cell_y) * params.width + block_x * B + cell_x;
}

@compute @workgroup_size(16, 16)
fn eliminate(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_id) cell: vec3<u32>) {
  let r = params.pivot;
  let index = cell.y * B + cell.x;

  if (params.phase == 0u) {
    let dst = address(r, r, cell.y, cell.x);
    current_block[index] = matrix[dst];
    workgroupBarrier();
    for (var k = 0u; k < B; k++) {
      let best = min(current_block[index], current_block[cell.y * B + k] + current_block[k * B + cell.x]);
      workgroupBarrier();
      current_block[index] = best;
      workgroupBarrier();
    }
    matrix[dst] = current_block[index];
    return;
  }

  let column = group.x + select(0u, 1u, group.x >= r);
  var block_y = group.y + select(0u, 1u, group.y >= r);
  var block_x = column;
  if (params.phase == 1u) {
    block_y = r;
    if (group.y == 1u) {
      block_y = column;
      block_x = r;
    }
  }
  let dst = address(block_y, block_x, cell.y, cell.x);
  var best = matrix[dst];

  if (params.phase == 1u) {
    // The pivot is already closed. Each updated strip entry uses a
    // min-plus product of the original strip and the closed pivot.
    let pivot_cell = matrix[address(r, r, cell.y, cell.x)];
    left_block[index] = select(pivot_cell, best, group.y == 1u);
    right_block[index] = select(best, pivot_cell, group.y == 1u);
  } else {
    left_block[index] = matrix[address(block_y, r, cell.y, cell.x)];
    right_block[index] = matrix[address(r, block_x, cell.y, cell.x)];
  }
  workgroupBarrier();
  for (var k = 0u; k < B; k++) {
    best = min(best, left_block[cell.y * B + k] + right_block[k * B + cell.x]);
  }
  matrix[dst] = best;
}
