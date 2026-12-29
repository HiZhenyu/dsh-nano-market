#!/usr/bin/env python3
# data-voice PostgreSQL 轻量查询客户端（psycopg2，无 psql 可执行文件时的后端）。
# 从 stdin 读 SQL；支持 --mode csv|plain，--readonly 强制服务端只读会话。
import argparse, csv, datetime, decimal, json, sys

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--host', default='127.0.0.1')
    ap.add_argument('--port', default='5432')
    ap.add_argument('--user', required=True)
    ap.add_argument('--db', default='postgres')
    ap.add_argument('--mode', default='csv', choices=['csv', 'plain'])
    ap.add_argument('--readonly', action='store_true')
    ap.add_argument('--max-rows', type=int, default=2000)
    args = ap.parse_args()
    import os
    try:
        import psycopg2
    except Exception as e:
        sys.stderr.write('缺少 psycopg2（pip install psycopg2-binary）: ' + str(e) + '\n')
        sys.exit(2)
    sql = sys.stdin.read()
    try:
        conn = psycopg2.connect(host=args.host, port=int(args.port), user=args.user, dbname=args.db,
                                password=os.environ.get('PGPASSWORD') or None, connect_timeout=5,
                                application_name='data-voice')
    except Exception as e:
        sys.stderr.write('PostgreSQL 连接失败: ' + str(e).strip().splitlines()[0] + '\n')
        sys.exit(3)
    try:
        conn.autocommit = True
        if args.readonly:
            conn.set_session(readonly=True, autocommit=True)
        cur = conn.cursor()
        cur.execute(sql)
        if cur.description is None:
            conn.commit()
            sys.stdout.write('OK\n')
            return
        cols = [d.name for d in cur.description]
        rows = cur.fetchmany(max(1, min(args.max_rows, 100000)))
        if args.mode == 'csv':
            w = csv.writer(sys.stdout, lineterminator='\n')
            w.writerow(cols)
            for r in rows:
                out = []
                for v in r:
                    if v is None: out.append('')
                    elif isinstance(v, (datetime.datetime, datetime.date, datetime.time)): out.append(v.isoformat())
                    elif isinstance(v, decimal.Decimal): out.append(str(v))
                    elif isinstance(v, (dict, list)): out.append(json.dumps(v, ensure_ascii=False))
                    else: out.append(str(v))
                w.writerow(out)
        else:
            for r in rows:
                sys.stdout.write('\t'.join('' if v is None else str(v) for v in r) + '\n')
        conn.close()
    except Exception as e:
        sys.stderr.write('PostgreSQL 查询失败: ' + str(e).strip().splitlines()[0] + '\n')
        sys.exit(4)

if __name__ == '__main__':
    main()
