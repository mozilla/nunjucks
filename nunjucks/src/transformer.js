'use strict';

var nodes = require('./nodes');
var lib = require('./lib');

var sym = 0;
function gensym() {
  return 'hole_' + sym++;
}

// copy-on-write version of map
function mapCOW(arr, func) {
  var res = null;
  for (let i = 0; i < arr.length; i++) {
    const item = func(arr[i]);

    if (item !== arr[i]) {
      if (!res) {
        res = arr.slice();
      }

      res[i] = item;
    }
  }

  return res || arr;
}

function walk(ast, func, depthFirst) {
  if (!(ast instanceof nodes.Node)) {
    return ast;
  }

  if (!depthFirst) {
    const astT = func(ast);

    // Returning a node means the visitor has handled its children.
    if (astT) {
      return astT;
    }
  }

  if (ast instanceof nodes.NodeList) {
    const children = mapCOW(ast.children, (node) => walk(node, func, depthFirst));

    if (children !== ast.children) {
      ast = new nodes[ast.typename](ast.lineno, ast.colno, children);
    }
  } else if (ast instanceof nodes.CallExtension) {
    const args = walk(ast.args, func, depthFirst);
    const contentArgs = mapCOW(ast.contentArgs, (node) => walk(node, func, depthFirst));

    if (args !== ast.args || contentArgs !== ast.contentArgs) {
      ast = new nodes[ast.typename](ast.extName, ast.prop, args, contentArgs);
    }
  } else {
    const props = ast.fields.map((field) => ast[field]);
    const propsT = mapCOW(props, (prop) => {
      // Compare.ops is an array, not a NodeList.
      if (Array.isArray(prop) && ast instanceof nodes.Compare) {
        return mapCOW(prop, (item) => walk(item, func, depthFirst));
      }
      return walk(prop, func, depthFirst);
    });

    if (propsT !== props) {
      ast = new nodes[ast.typename](ast.lineno, ast.colno);
      propsT.forEach((prop, i) => {
        ast[ast.fields[i]] = prop;
      });
    }
  }

  return depthFirst ? (func(ast) || ast) : ast;
}

function depthWalk(ast, func) {
  return walk(ast, func, true);
}

function _liftFilters(node, asyncFilters, prop) {
  var children = [];

  // A template identifier cannot contain '!'. Keep the compiler's frame
  // keys distinct from user variables such as hole_0.
  function temporary(lineno, colno) {
    return new nodes.Symbol(lineno, colno, '!' + gensym());
  }

  function liftExpression(expr) {
    const {lineno, colno} = expr;
    const symbol = temporary(lineno, colno);
    children.push(new nodes.AsyncExpression(lineno, colno, expr, symbol));
    return symbol;
  }

  function lift(descNode) {
    const {lineno, colno} = descNode;
    if (descNode instanceof nodes.Compare && asyncFilters.length) {
      // Keep each operand's filters with it. An earlier comparison may
      // skip that operand altogether.
      const expr = _liftFilters(descNode.expr, asyncFilters);
      const ops = mapCOW(descNode.ops, op => _liftFilters(op, asyncFilters));
      if (ops === descNode.ops && expr === descNode.expr) {
        return descNode;
      }
      return liftExpression(new nodes.Compare(lineno, colno, expr, ops));
    }

    // Hoisting an entire comparison past a short-circuiting operator would
    // evaluate even its synchronous operands on an unselected branch.
    if (asyncFilters.length && (descNode instanceof nodes.And ||
      descNode instanceof nodes.Or || descNode instanceof nodes.InlineIf) &&
      descNode.findAll(nodes.Compare).length) {
      return liftConditional(descNode);
    }

    if ((descNode instanceof nodes.Filter &&
      lib.indexOf(asyncFilters, descNode.name.value) !== -1) ||
      descNode instanceof nodes.CallExtensionAsync) {
      // Arguments can themselves contain async filters.
      const args = walk(descNode.args, lift);
      const symbol = temporary(lineno, colno);
      children.push(new nodes.FilterAsync(lineno, colno, descNode.name, args, symbol));
      return symbol;
    }
    return undefined;
  }

  function liftConditional(expr) {
    const {lineno, colno} = expr;
    if (expr instanceof nodes.InlineIf) {
      const cond = walk(expr.cond, lift);
      const body = _liftFilters(expr.body, asyncFilters);
      const other = expr.else_ && _liftFilters(expr.else_, asyncFilters);
      if (body === expr.body && other === expr.else_) {
        return cond === expr.cond ? expr : new nodes.InlineIf(lineno, colno, cond, body, other);
      }
      const fallback = other || new nodes.Literal(lineno, colno, '');
      return liftExpression(new nodes.InlineIf(lineno, colno, cond, body, fallback));
    }

    const left = walk(expr.left, lift);
    const right = _liftFilters(expr.right, asyncFilters);
    if (right === expr.right) {
      return left === expr.left ? expr : new nodes[expr.typename](lineno, colno, left, right);
    }
    // For and/or a missing branch returns the left operand's original value.
    const and = expr instanceof nodes.And;
    const choice = new nodes.InlineIf(lineno, colno, left, and ? right : null, and ? null : right);
    return liftExpression(choice);
  }

  const walked = walk(prop ? node[prop] : node, lift);

  if (prop) {
    node[prop] = walked;
  } else {
    node = walked;
  }

  if (children.length) {
    children.push(node);

    return new nodes.NodeList(
      node.lineno,
      node.colno,
      children
    );
  } else {
    return node;
  }
}

function liftFilters(ast, asyncFilters) {
  return depthWalk(ast, (node) => {
    if (node instanceof nodes.Output) {
      return _liftFilters(node, asyncFilters);
    } else if (node instanceof nodes.Set) {
      return _liftFilters(node, asyncFilters, 'value');
    } else if (node instanceof nodes.For) {
      return _liftFilters(node, asyncFilters, 'arr');
    } else if (node instanceof nodes.If) {
      return _liftFilters(node, asyncFilters, 'cond');
    } else if (node instanceof nodes.CallExtension) {
      return _liftFilters(node, asyncFilters, 'args');
    } else {
      return undefined;
    }
  });
}

function liftSuper(ast) {
  return walk(ast, (blockNode) => {
    if (!(blockNode instanceof nodes.Block)) {
      return;
    }

    let hasSuper = false;
    const symbol = gensym();

    blockNode.body = walk(blockNode.body, (node) => { // eslint-disable-line consistent-return
      if (node instanceof nodes.FunCall && node.name.value === 'super') {
        hasSuper = true;
        return new nodes.Symbol(node.lineno, node.colno, symbol);
      }
    });

    if (hasSuper) {
      blockNode.body.children.unshift(new nodes.Super(
        0, 0, blockNode.name, new nodes.Symbol(0, 0, symbol)
      ));
    }
  });
}

function convertStatements(ast) {
  return depthWalk(ast, (node) => {
    if (!(node instanceof nodes.If) && !(node instanceof nodes.For)) {
      return undefined;
    }

    let async = false;
    walk(node, (child) => {
      if (child instanceof nodes.FilterAsync ||
        child instanceof nodes.IfAsync ||
        child instanceof nodes.AsyncEach ||
        child instanceof nodes.AsyncAll ||
        child instanceof nodes.CallExtensionAsync) {
        async = true;
        // Stop iterating by returning the node
        return child;
      }
      return undefined;
    });

    if (async) {
      if (node instanceof nodes.If) {
        return new nodes.IfAsync(
          node.lineno,
          node.colno,
          node.cond,
          node.body,
          node.else_
        );
      } else if (node instanceof nodes.For && !(node instanceof nodes.AsyncAll)) {
        return new nodes.AsyncEach(
          node.lineno,
          node.colno,
          node.arr,
          node.name,
          node.body,
          node.else_
        );
      }
    }
    return undefined;
  });
}

function cps(ast, asyncFilters) {
  return convertStatements(liftSuper(liftFilters(ast, asyncFilters)));
}

function transform(ast, asyncFilters) {
  return cps(ast, asyncFilters || []);
}

// var parser = require('./parser');
// var src = 'hello {% foo %}{% endfoo %} end';
// var ast = transform(parser.parse(src, [new FooExtension()]), ['bar']);
// nodes.printNodes(ast);

module.exports = {
  transform: transform
};
