package main

// 一次性的 IPC 成本探针：测量「Node ↔ Go 子进程」走 stdin/stdout 行协议时，
// 一次往返到底要多少毫秒，以及不同 payload 大小下的额外拷贝成本。
//
// 这不是产品代码，用来给「要不要把热路径迁到 Go」提供数据：
//   - 每 chunk / 每帧的路径，单次 JS 成本只有微秒级；
//   - 只要 IPC 往返 > 单次 JS 成本，迁移就是负优化。
//
// 用法：go run ./cmd/ipc-probe  （由 Node 侧脚本 spawn，不需要手动跑）

import (
	"bufio"
	"encoding/json"
	"os"
)

type req struct {
	ID   int    `json:"id"`
	Op   string `json:"op"`
	Text string `json:"text"`
}

type resp struct {
	ID     int    `json:"id"`
	Length int    `json:"length"`
	Runes  int    `json:"runes"`
}

func main() {
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	out := bufio.NewWriterSize(os.Stdout, 1<<20)
	enc := json.NewEncoder(out)

	for {
		line, err := in.ReadBytes('\n')
		if err != nil {
			return
		}
		var r req
		if json.Unmarshal(line, &r) != nil {
			continue
		}
		switch r.Op {
		case "echo":
			_ = enc.Encode(resp{ID: r.ID, Length: len(r.Text)})
		case "tokens":
			// 与 src/util.mjs#estimateTokens 同语义：按码点计数，CJK 计 1，其它按 4 字符 1 token
			n := 0
			for _, ch := range r.Text {
				if ch < 128 {
					n++
				} else {
					n += 4
				}
			}
			_ = enc.Encode(resp{ID: r.ID, Runes: n / 4})
		default:
			_ = enc.Encode(resp{ID: r.ID})
		}
		_ = out.Flush()
	}
}
